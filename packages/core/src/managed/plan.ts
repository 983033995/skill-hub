import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { SkillHubError } from "@skill-hub/shared";
import { parseSkillMd } from "../parse.js";
import { hashSkillTree, inspectSkillTree, type SkillTreeEntry } from "../tree.js";
import type { SkillMeta } from "../types.js";
import { readManagedRollbackLock } from "./backup.js";
import { inspectCanonicalSkill, rejectCanonicalGitMetadata } from "./canonical.js";
import {
  conflictError,
  isErrno,
  isInside,
  normalizeRequestedNames,
  pathError,
  resolveManagedPath,
  safeChild,
} from "./helpers.js";
import { sourceIdentity } from "./lock-store.js";
import {
  canonicalMeta,
  findSkillFile,
  provenanceFor,
  sourceForLockedSkill,
  sourceLabel,
  sourcesForInstall,
} from "./source.js";
import type {
  ManagedAction,
  ManagedFileChange,
  ManagedLockFile,
  ManagedSourceLock,
  ManageSkillsOptions,
  ManageSkillsResult,
  PlannedSkill,
  SourceSkill,
} from "./types.js";

function sameSource(left: ManagedSourceLock, right: ManagedSourceLock): boolean {
  return (
    left.type === right.type &&
    left.path === right.path &&
    left.url === right.url &&
    left.ref === right.ref &&
    left.subpath === right.subpath &&
    left.overlayOf === right.overlayOf
  );
}

export async function planInstall(
  sources: SourceSkill[],
  lock: ManagedLockFile,
  canonicalRoot: string,
): Promise<PlannedSkill[]> {
  const plan: PlannedSkill[] = [];
  for (const source of sources) {
    const destination = safeChild(canonicalRoot, source.name, "canonical skill");
    const existing = await inspectCanonicalSkill(canonicalRoot, source.name);
    const locked = lock.skills[source.name];
    if (!existing) {
      if (locked) {
        throw conflictError("managed lock 存在但 canonical Skill 缺失", { name: source.name });
      }
      plan.push({ source, destination, operation: "install" });
      continue;
    }
    if (!locked) {
      throw conflictError("canonical 已有同名 Skill，拒绝覆盖未知来源", {
        name: source.name,
        path: destination,
      });
    }
    if (existing.treeHash !== locked.treeHash) {
      throw conflictError("canonical Skill 存在未受管的本地修改", {
        name: source.name,
        expectedTreeHash: locked.treeHash,
        actualTreeHash: existing.treeHash,
      });
    }
    if (!sameSource(locked, source.lock)) {
      throw conflictError("同名 Skill 已绑定到另一来源", {
        name: source.name,
        existingSource: sourceLabel(locked),
        requestedSource: sourceLabel(source.lock),
      });
    }
    if (existing.treeHash !== source.lock.treeHash) {
      throw conflictError("来源已有新版本，请使用 update", { name: source.name });
    }
    plan.push({ source, destination, existing, operation: "noop" });
  }
  return plan;
}

export async function planAdopt(
  sources: SourceSkill[],
  lock: ManagedLockFile,
  canonicalRoot: string,
): Promise<PlannedSkill[]> {
  const plan: PlannedSkill[] = [];
  for (const source of sources) {
    const destination = safeChild(canonicalRoot, source.name, "canonical skill");
    const existing = await inspectCanonicalSkill(canonicalRoot, source.name);
    const locked = lock.skills[source.name];
    if (!existing) {
      throw new SkillHubError({
        code: "E_NOT_FOUND",
        message: "adopt 需要已有 canonical Skill",
        details: { name: source.name, path: destination },
      });
    }
    if (locked) {
      if (
        sameSource(locked, source.lock) &&
        locked.treeHash === existing.treeHash &&
        existing.treeHash === source.lock.treeHash
      ) {
        plan.push({ source, destination, existing, operation: "noop" });
        continue;
      }
      throw conflictError("canonical Skill 已有不同或过期的来源绑定", { name: source.name });
    }
    if (existing.treeHash !== source.lock.treeHash) {
      throw conflictError("adopt 只允许全目录内容完全一致的来源", {
        name: source.name,
        canonicalTreeHash: existing.treeHash,
        sourceTreeHash: source.lock.treeHash,
      });
    }
    plan.push({ source, destination, existing, operation: "adopt" });
  }
  return plan;
}

function treeChanges(before: SkillTreeEntry[], after: SkillTreeEntry[]): ManagedFileChange[] {
  const isGitMetadata = (entry: SkillTreeEntry) =>
    entry.path === ".git" ||
    entry.path.startsWith(`.git${path.posix.sep}`) ||
    entry.path.startsWith(".git/");
  const previous = new Map(
    before
      .filter((entry) => entry.path && !isGitMetadata(entry))
      .map((entry) => [entry.path, entry]),
  );
  const next = new Map(
    after
      .filter((entry) => entry.path && !isGitMetadata(entry))
      .map((entry) => [entry.path, entry]),
  );
  return [...new Set([...previous.keys(), ...next.keys()])].sort().flatMap((filePath) => {
    const a = previous.get(filePath);
    const b = next.get(filePath);
    if (a?.kind === b?.kind && a?.contentHash === b?.contentHash && a?.executable === b?.executable)
      return [];
    return [
      {
        path: filePath,
        change: !a ? "added" : !b ? "removed" : "modified",
        before: a,
        after: b,
      } satisfies ManagedFileChange,
    ];
  });
}

export function updatePlanToken(
  plan: PlannedSkill[],
  currentLock: ManagedLockFile,
  canonicalRoot: string,
  stateRoot: string,
  action: "update" | "migrate-source" = "update",
  allowAuditRisk = false,
): string {
  const payload = {
    contract: action === "update" ? "skill-hub-update-plan-v2" : "skill-hub-migrate-source-plan-v1",
    canonicalRoot,
    stateRoot,
    ...(action === "update" ? { allowAuditRisk: allowAuditRisk === true } : {}),
    items: [...plan]
      .sort((a, b) => (a.source.name < b.source.name ? -1 : a.source.name > b.source.name ? 1 : 0))
      .map((entry) => ({
        name: entry.source.name,
        destination: entry.destination,
        operation: entry.operation,
        previousSource: sourceIdentity(currentLock.skills[entry.source.name]!),
        currentTreeHash: entry.existing!.treeHash,
        nextSource: sourceIdentity(entry.source.lock),
        ...(action === "update" ? { auditDigest: entry.audit!.auditDigest } : {}),
      })),
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`;
}

/** Rebind provenance only: neither local edits nor a newer upstream may become the baseline. */
export async function planSourceMigration(
  options: ManageSkillsOptions,
  lock: ManagedLockFile,
  canonicalRoot: string,
  stateRoot: string,
): Promise<{ plan: PlannedSkill[]; cleanup: () => Promise<void> }> {
  const name = normalizeRequestedNames(options.names)![0]!;
  const previousLock = lock.skills[name];
  if (!previousLock) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: `没有此 Skill 的 managed 来源锁: ${name}`,
    });
  }
  const existing = await inspectCanonicalSkill(canonicalRoot, name);
  if (!existing) throw pathError("来源迁移要求 canonical Skill 存在", { name });
  await rejectCanonicalGitMetadata(existing.path, name);
  if (existing.treeHash !== previousLock.treeHash) {
    throw conflictError("检测到 canonical 本地修改，拒绝来源迁移", { name });
  }
  const resolved = await sourcesForInstall(
    options.source!,
    options.ref,
    [name],
    previousLock.overlayOf,
  );
  try {
    const source = resolved.skills[0]!;
    const sourcePath = await realpath(source.skillPath);
    if (
      isInside(canonicalRoot, sourcePath) ||
      isInside(stateRoot, sourcePath) ||
      isInside(sourcePath, canonicalRoot) ||
      isInside(sourcePath, stateRoot)
    ) {
      throw pathError("迁移来源必须独立于 canonical/state 目录", { name });
    }
    if (source.lock.treeHash !== previousLock.treeHash) {
      throw conflictError("新来源内容与已安装锁基线不同；来源迁移不执行内容升级", {
        name,
        expectedTreeHash: previousLock.treeHash,
        actualTreeHash: source.lock.treeHash,
      });
    }
    return {
      plan: [
        {
          source,
          destination: existing.path,
          existing,
          previousLock,
          changes: [],
          operation: sameManagedSourceLock(previousLock, source.lock) ? "noop" : "migrate-source",
        },
      ],
      cleanup: resolved.cleanup,
    };
  } catch (error) {
    await resolved.cleanup();
    throw error;
  }
}

export function checkUpdatePlanToken(expected: string | undefined, actual: string): void {
  if (expected !== undefined && expected !== actual) {
    throw conflictError("计划已变化，请重新预览并确认", {});
  }
}

export async function planUpdate(
  names: string[] | undefined,
  lock: ManagedLockFile,
  canonicalRoot: string,
): Promise<{ plan: PlannedSkill[]; cleanup: () => Promise<void> }> {
  const selectedNames = names ?? Object.keys(lock.skills).sort((a, b) => a.localeCompare(b));
  if (selectedNames.length === 0) {
    throw new SkillHubError({ code: "E_NOT_FOUND", message: "没有可更新的 managed Skill" });
  }
  const cleanups: Array<() => Promise<void>> = [];
  try {
    const plan: PlannedSkill[] = [];
    for (const name of selectedNames) {
      const sourceLock = lock.skills[name];
      if (!sourceLock) {
        throw new SkillHubError({
          code: "E_NOT_FOUND",
          message: `没有此 Skill 的 managed 来源锁: ${name}`,
          details: { name },
        });
      }
      const existing = await inspectCanonicalSkill(canonicalRoot, name);
      if (!existing) {
        throw new SkillHubError({
          code: "E_NOT_FOUND",
          message: "managed lock 对应的 canonical Skill 不存在",
          details: { name },
        });
      }
      if (existing.treeHash !== sourceLock.treeHash) {
        throw conflictError("检测到 canonical Skill 全目录本地修改，拒绝 update", {
          name,
          expectedTreeHash: sourceLock.treeHash,
          actualTreeHash: existing.treeHash,
        });
      }
      await rejectCanonicalGitMetadata(existing.path, name);
      const resolved = await sourceForLockedSkill(name, sourceLock);
      cleanups.push(resolved.cleanup);
      const [before, after] = await Promise.all([
        inspectSkillTree(existing.path),
        inspectSkillTree(resolved.source.skillPath),
      ]);
      if (
        before.treeHash !== existing.treeHash ||
        after.treeHash !== resolved.source.lock.treeHash
      ) {
        throw conflictError("Skill 内容在生成更新计划期间变化，请重新预览", { name });
      }
      plan.push({
        source: resolved.source,
        destination: safeChild(canonicalRoot, name, "canonical skill"),
        existing,
        operation: existing.treeHash === resolved.source.lock.treeHash ? "noop" : "update",
        previousLock: sourceLock,
        changes: treeChanges(before.entries, after.entries),
      });
    }
    return {
      plan,
      cleanup: async () => {
        await Promise.all(cleanups.map((cleanup) => cleanup()));
      },
    };
  } catch (error) {
    await Promise.allSettled(cleanups.map((cleanup) => cleanup()));
    throw error;
  }
}

export async function planRollback(
  name: string,
  backupPath: string,
  lock: ManagedLockFile,
  canonicalRoot: string,
  stateRoot: string,
): Promise<PlannedSkill> {
  const currentLock = lock.skills[name];
  if (!currentLock) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: `没有此 Skill 的 managed 来源锁: ${name}`,
      details: { name },
    });
  }

  const existing = await inspectCanonicalSkill(canonicalRoot, name);
  if (!existing) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: "managed lock 对应的 canonical Skill 不存在",
      details: { name },
    });
  }
  await rejectCanonicalGitMetadata(existing.path, name);
  if (existing.treeHash !== currentLock.treeHash) {
    throw conflictError("检测到 canonical Skill 全目录本地修改，拒绝 rollback", {
      name,
      expectedTreeHash: currentLock.treeHash,
      actualTreeHash: existing.treeHash,
    });
  }

  const backupsRoot = safeChild(stateRoot, "backups", "managed backups");
  let backupsInfo;
  try {
    backupsInfo = await lstat(backupsRoot);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      throw new SkillHubError({
        code: "E_NOT_FOUND",
        message: "managed backups 目录不存在",
        details: { path: backupsRoot },
      });
    }
    throw error;
  }
  if (backupsInfo.isSymbolicLink() || !backupsInfo.isDirectory()) {
    throw pathError("managed backups 不能是 symlink 或普通文件", { path: backupsRoot });
  }
  const backupsReal = await realpath(backupsRoot);
  const requestedBackup = resolveManagedPath(backupPath, "rollback backupPath");
  const relative = path.relative(backupsReal, requestedBackup);
  const parts = relative.split(path.sep);
  if (
    path.isAbsolute(relative) ||
    parts.length !== 2 ||
    parts[0] === ".." ||
    parts[0] === "" ||
    parts[1] !== name
  ) {
    throw pathError("rollback 仅接受 managed backups/<batch>/<skill> 中的精确 Skill 备份路径", {
      path: requestedBackup,
      name,
    });
  }
  const batchId = parts[0]!;
  if (!/^\d{17}-\d+-[0-9a-f]{12}$/.test(batchId)) {
    throw pathError("rollback 备份批次名称无效", { batchId });
  }
  const batchDir = safeChild(backupsReal, batchId, "managed rollback batch");
  const batchInfo = await lstat(batchDir);
  if (batchInfo.isSymbolicLink() || !batchInfo.isDirectory()) {
    throw pathError("managed rollback batch 不能是 symlink 或普通文件", { path: batchDir });
  }
  const batchReal = await realpath(batchDir);
  if (batchReal !== batchDir || path.dirname(batchReal) !== backupsReal) {
    throw pathError("managed rollback batch 必须是 backups 下的直接子目录", {
      path: batchDir,
    });
  }

  const selectedBackup = safeChild(batchReal, name, "managed rollback skill");
  const backupInfo = await lstat(selectedBackup);
  if (backupInfo.isSymbolicLink() || !backupInfo.isDirectory()) {
    throw pathError("managed rollback Skill 备份必须是普通目录", { path: selectedBackup });
  }
  const backupReal = await realpath(selectedBackup);
  if (backupReal !== selectedBackup || path.dirname(backupReal) !== batchReal) {
    throw pathError("managed rollback Skill 备份必须是批次内的直接子目录", {
      path: selectedBackup,
    });
  }

  const previousLock = (await readManagedRollbackLock(batchReal, batchId)).skills[name];
  if (!previousLock) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: `回滚快照中没有 Skill: ${name}`,
      details: { name, path: batchReal },
    });
  }
  await rejectCanonicalGitMetadata(backupReal, name, false);
  const backupHash = await hashSkillTree(backupReal);
  if (backupHash !== previousLock.treeHash) {
    throw new SkillHubError({
      code: "E_BACKUP",
      message: "回滚备份与其来源锁 treeHash 不一致",
      details: { name, expected: previousLock.treeHash, actual: backupHash },
    });
  }

  const skillFile = await findSkillFile(backupReal);
  const meta = await parseSkillMd(skillFile, {
    source: sourceLabel(previousLock),
    provenance: provenanceFor(previousLock),
    fallbackName: name,
  });
  if (meta.name !== name) {
    throw conflictError("回滚备份中的 Skill 名称与目标不一致", {
      expected: name,
      actual: meta.name,
      path: backupReal,
    });
  }

  return {
    source: { name, skillPath: backupReal, meta, lock: previousLock },
    destination: safeChild(canonicalRoot, name, "canonical skill"),
    existing,
    operation:
      existing.treeHash === previousLock.treeHash &&
      sameManagedSourceLock(currentLock, previousLock)
        ? "noop"
        : "update",
  };
}

function sameManagedSourceLock(left: ManagedSourceLock, right: ManagedSourceLock): boolean {
  return (
    left.type === right.type &&
    left.path === right.path &&
    left.url === right.url &&
    left.ref === right.ref &&
    left.commit === right.commit &&
    left.subpath === right.subpath &&
    left.overlayOf === right.overlayOf &&
    left.treeHash === right.treeHash
  );
}

export async function resultFromPlan(
  action: ManagedAction,
  dryRun: boolean,
  canonicalRoot: string,
  lockPath: string,
  plan: PlannedSkill[],
  backupPaths: Map<string, string> = new Map(),
): Promise<ManageSkillsResult> {
  const skills: SkillMeta[] = [];
  for (const entry of plan) {
    if (dryRun) {
      skills.push(canonicalMeta(entry.source.meta, entry.destination, entry.source.lock));
      continue;
    }
    const file = await findSkillFile(entry.destination);
    const meta = await parseSkillMd(file, {
      source: sourceLabel(entry.source.lock),
      provenance: provenanceFor(entry.source.lock),
      fallbackName: entry.source.name,
    });
    skills.push(canonicalMeta(meta, entry.destination, entry.source.lock));
  }
  return {
    action,
    dryRun,
    canonicalDir: canonicalRoot,
    lockPath,
    items: plan.map((entry) => ({
      name: entry.source.name,
      action: action === "rollback" ? "rollback" : entry.operation,
      status: dryRun ? entry.audit?.blocked ? "blocked" : "planned"
        : entry.operation === "noop" ? "unchanged" : "applied",
      ...(entry.audit ? { audit: entry.audit } : {}),
      ...(!dryRun && entry.audit?.auditOverride ? { auditOverride: entry.audit.auditOverride } : {}),
      source: sourceLabel(entry.source.lock),
      sourceTreeHash: entry.source.lock.treeHash,
      currentTreeHash: entry.existing?.treeHash,
      backupPath: backupPaths.get(entry.source.name),
      ...(action === "migrate-source"
        ? { previousSource: entry.previousLock, nextSource: entry.source.lock }
        : {}),
      ...(entry.changes !== undefined
        ? {
            changes: entry.changes,
            currentRevision: entry.previousLock?.commit ?? null,
            upstreamRevision: entry.source.lock.commit ?? null,
            sourceLockChanged:
              JSON.stringify(sourceIdentity(entry.previousLock!)) !==
              JSON.stringify(sourceIdentity(entry.source.lock)),
          }
        : {}),
    })),
    skills: skills.sort((a, b) => a.name.localeCompare(b.name)),
  };
}
