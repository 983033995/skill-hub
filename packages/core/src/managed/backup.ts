import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { SkillHubError } from "@skill-hub/shared";
import { hashSkillTree } from "../tree.js";
import { copySkillTree } from "./canonical.js";
import {
  configError,
  ensureDirectDirectory,
  isErrno,
  safeChild,
  unlinkIfPresent,
} from "./helpers.js";
import { validateManagedSourceLock } from "./lock-store.js";
import type { ManagedLockFile, ManagedSourceLock, PlannedSkill } from "./types.js";

const MANAGED_ROLLBACK_FILENAME = "managed-rollback.json";

function batchName(): string {
  return `${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${process.pid}-${randomBytes(6).toString("hex")}`;
}

export async function backupExistingSkills(
  stateRoot: string,
  plan: PlannedSkill[],
  currentLock: ManagedLockFile,
): Promise<{ backupDir?: string; backupPaths: Map<string, string> }> {
  const updates = plan.filter(
    (entry) =>
      (entry.operation === "update" || entry.operation === "migrate-source") && entry.existing,
  );
  if (updates.length === 0) return { backupPaths: new Map() };
  const backupBase = safeChild(stateRoot, "backups", "managed backups");
  await ensureDirectDirectory(backupBase, "managed backups");
  const backupDir = safeChild(backupBase, batchName(), "managed backup 批次");
  await mkdir(backupDir, { recursive: false, mode: 0o700 });
  const backupPaths = new Map<string, string>();
  for (const entry of updates) {
    const backupPath = safeChild(backupDir, entry.source.name, "managed backup skill");
    await copySkillTree(entry.existing!.path, backupPath);
    const backupHash = await hashSkillTree(backupPath);
    if (backupHash !== entry.existing!.treeHash) {
      throw new SkillHubError({
        code: "E_BACKUP",
        message: "Skill backup 树 hash 校验失败",
        details: {
          name: entry.source.name,
          expected: entry.existing!.treeHash,
          actual: backupHash,
        },
      });
    }
    backupPaths.set(entry.source.name, backupPath);
  }
  const rollbackSkills: Record<string, ManagedSourceLock> = {};
  for (const entry of updates) {
    const previousLock = currentLock.skills[entry.source.name];
    if (!previousLock || previousLock.treeHash !== entry.existing!.treeHash) {
      throw new SkillHubError({
        code: "E_CONFLICT",
        message: "managed lock 与待备份 Skill 不一致，拒绝建立回滚点",
        details: { name: entry.source.name },
      });
    }
    rollbackSkills[entry.source.name] = previousLock;
  }
  await writeManagedRollbackManifest(backupDir, rollbackSkills);
  return { backupDir, backupPaths };
}

async function writeManagedRollbackManifest(
  backupDir: string,
  skills: Record<string, ManagedSourceLock>,
): Promise<void> {
  const target = safeChild(backupDir, MANAGED_ROLLBACK_FILENAME, "managed rollback manifest");
  const temporary = safeChild(
    backupDir,
    `.managed-rollback-${randomBytes(8).toString("hex")}.tmp`,
    "managed rollback manifest 临时文件",
  );
  try {
    await writeFile(
      temporary,
      `${JSON.stringify({ version: 1, batchId: path.basename(backupDir), skills }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    await rename(temporary, target);
  } finally {
    await unlinkIfPresent(temporary);
  }
}

export async function readManagedRollbackLock(
  batchDir: string,
  batchId: string,
): Promise<ManagedLockFile> {
  const manifestPath = safeChild(batchDir, MANAGED_ROLLBACK_FILENAME, "managed rollback manifest");
  let info;
  try {
    info = await lstat(manifestPath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      throw new SkillHubError({
        code: "E_NOT_FOUND",
        message: "该旧备份没有受支持的来源锁快照，不能安全回滚",
        details: { path: manifestPath },
        cause: error,
      });
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw configError("managed rollback manifest 不能是 symlink 或目录", {
      path: manifestPath,
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SkillHubError({
        code: "E_CONFIG",
        message: "managed rollback manifest 不是有效 JSON",
        details: { path: manifestPath },
        cause: error,
      });
    }
    throw error;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw configError("managed rollback manifest 必须是对象", { path: manifestPath });
  }
  const manifest = raw as { version?: unknown; batchId?: unknown; skills?: unknown };
  if (
    manifest.version !== 1 ||
    manifest.batchId !== batchId ||
    !manifest.skills ||
    typeof manifest.skills !== "object" ||
    Array.isArray(manifest.skills)
  ) {
    throw configError("managed rollback manifest schema 或批次无效", {
      path: manifestPath,
      expectedBatchId: batchId,
    });
  }
  const skills: Record<string, ManagedSourceLock> = {};
  for (const [name, source] of Object.entries(manifest.skills as Record<string, unknown>)) {
    skills[name] = validateManagedSourceLock(name, source);
  }
  return { version: 1, skills };
}
