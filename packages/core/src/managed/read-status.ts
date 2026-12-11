import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { SkillHubError } from "@skill-hub/shared";
import { scanSkills } from "../scan.js";
import { hashSkillTree } from "../tree.js";
import type { SkillMeta } from "../types.js";
import { inspectCanonicalSkill } from "./canonical.js";
import { asErrorMessage, assertInside, pathError, safeChild } from "./helpers.js";
import { MANAGED_LOCK_FILENAME } from "./lock-store.js";
import { canonicalMeta, checkoutGithub, sourceForLockedSkill, sourceLabel } from "./source.js";
import type {
  GitCheckout,
  ManagedLockFile,
  ManagedReadIssue,
  ManageSkillItem,
  ManageSkillsResult,
} from "./types.js";

function readIssue(
  error: unknown,
  phase: ManagedReadIssue["phase"],
  name?: string,
  filePath?: string,
): ManagedReadIssue {
  return {
    phase,
    code: error instanceof SkillHubError ? error.code : "E_PATH",
    message: asErrorMessage(error),
    ...(name ? { name } : {}),
    ...(filePath ? { path: filePath } : {}),
  };
}

export async function checkManagedUpdates(
  canonical: { path: string; exists: boolean },
  stateRoot: string,
  lock: ManagedLockFile,
  requested: string[] | undefined,
): Promise<ManageSkillsResult> {
  const items: ManageSkillItem[] = [];
  const issues: ManagedReadIssue[] = [];
  // One immutable checkout per repository/ref within this invocation, including failed attempts.
  // No persistent cache and no writes to Hub state are required.
  const checkouts = new Map<string, Promise<GitCheckout>>();
  const resolveCheckout: typeof checkoutGithub = async (url, ref) => {
    const key = JSON.stringify([url, ref ?? "HEAD"]);
    let pending = checkouts.get(key);
    if (!pending) {
      pending = checkoutGithub(url, ref);
      checkouts.set(key, pending);
    }
    const checkout = await pending;
    return { ...checkout, cleanup: async () => undefined };
  };
  const names = requested ?? Object.keys(lock.skills).sort((a, b) => a.localeCompare(b));
  try {
    for (const name of names) {
      const source = lock.skills[name];
      const item: ManageSkillItem = {
        name,
        action: "check-updates",
        status: "blocked",
        localStatus: "blocked",
        upstreamStatus: "unknown",
        updateAvailable: null,
        errors: [],
      };
      if (!source) {
        item.status = "unmanaged";
        item.localStatus = "unmanaged";
        item.errors!.push(
          readIssue(
            new SkillHubError({
              code: "E_NOT_FOUND",
              message: "没有此 Skill 的 managed 来源锁",
            }),
            "lock",
            name,
          ),
        );
      } else {
        item.source = sourceLabel(source);
        item.lockedTreeHash = source.treeHash;
        item.currentRevision = source.commit ?? null;
        item.upstreamRevision = null;
        try {
          const current = canonical.exists
            ? await inspectCanonicalSkill(canonical.path, name)
            : undefined;
          if (!current) {
            item.status = "missing";
            item.localStatus = "missing";
            item.errors!.push(readIssue(pathError("canonical Skill 不存在", {}), "local", name));
          } else {
            item.currentTreeHash = current.treeHash;
            item.localStatus = current.treeHash === source.treeHash ? "clean" : "modified";
            item.status = item.localStatus === "clean" ? "present" : "modified";
          }
        } catch (error) {
          item.errors!.push(readIssue(error, "local", name));
        }
        // A local edit/missing target must not hide whether the recorded upstream changed.
        try {
          const resolved = await sourceForLockedSkill(name, source, resolveCheckout);
          try {
            item.sourceTreeHash = resolved.source.lock.treeHash;
            item.upstreamRevision = resolved.source.lock.commit ?? null;
            item.updateAvailable = source.treeHash !== resolved.source.lock.treeHash;
            item.upstreamStatus = item.updateAvailable ? "changed" : "unchanged";
          } finally {
            await resolved.cleanup();
          }
        } catch (error) {
          item.errors!.push({
            ...readIssue(error, "upstream", name, sourceLabel(source)),
            hint: "核对锁定来源路径/ref与访问错误；若来源已移动，显式使用 migrate-source <name> --source <新来源> 预览。新来源须与安装基线同内容；不要手改锁或自动猜上游。",
          });
        }
      }
      item.checkedAt = new Date().toISOString();
      item.applyBlocked = item.localStatus !== "clean" || item.upstreamStatus === "unknown";
      issues.push(...item.errors!);
      items.push(item);
    }
  } finally {
    for (const outcome of await Promise.allSettled(checkouts.values())) {
      if (outcome.status !== "fulfilled") continue; // Fetch error already belongs to each affected item.
      try {
        await outcome.value.cleanup();
      } catch (error) {
        issues.push(readIssue(error, "cleanup"));
      }
    }
  }
  return {
    action: "check-updates",
    dryRun: true,
    canonicalDir: canonical.path,
    lockPath: safeChild(stateRoot, MANAGED_LOCK_FILENAME, "managed lock"),
    items,
    skills: [],
    complete: issues.length === 0,
    issues,
  };
}

export async function listManagedSkills(
  canonical: { path: string; exists: boolean },
  stateRoot: string,
  lock: ManagedLockFile,
  requested: string[] | undefined,
): Promise<ManageSkillsResult> {
  const lockPath = safeChild(stateRoot, MANAGED_LOCK_FILENAME, "managed lock");
  const issues: ManagedReadIssue[] = [];
  if (!canonical.exists) {
    issues.push(
      readIssue(pathError("canonical 目录不存在", {}), "scan", undefined, canonical.path),
    );
    return {
      action: "list",
      dryRun: true,
      canonicalDir: canonical.path,
      lockPath,
      items: (requested ?? Object.keys(lock.skills))
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({
          name,
          action: "list",
          status: "missing",
          source: lock.skills[name] ? sourceLabel(lock.skills[name]!) : undefined,
        })),
      skills: [],
      complete: false,
      issues,
    };
  }
  let scanned: SkillMeta[] = [];
  try {
    scanned = await scanSkills(canonical.path, {
      onIssue: (issue) => issues.push({ ...issue, phase: "scan", code: "E_PATH" }),
    });
  } catch (error) {
    issues.push(readIssue(error, "scan", undefined, canonical.path));
  }
  const selected = requested ? scanned.filter((meta) => requested.includes(meta.name)) : scanned;
  const skills: SkillMeta[] = [];
  const presentItems: ManageSkillItem[] = [];
  for (const meta of selected) {
    const source = lock.skills[meta.name];
    try {
      const actualPath = await realpath(meta.path);
      assertInside(canonical.path, actualPath, "canonical skill");
      if ((await lstat(meta.path)).isSymbolicLink()) {
        throw pathError("canonical Skill 不能是 symlink", { name: meta.name, path: meta.path });
      }
      const currentTreeHash = await hashSkillTree(actualPath);
      skills.push(source ? canonicalMeta(meta, actualPath, source) : { ...meta, path: actualPath });
      presentItems.push({
        name: meta.name,
        action: "list",
        status: !source
          ? "unmanaged"
          : currentTreeHash === source.treeHash
            ? "present"
            : "modified",
        source: source ? sourceLabel(source) : undefined,
        currentTreeHash,
        sourceTreeHash: source?.treeHash,
      });
    } catch (error) {
      const issue = readIssue(error, "local", meta.name, meta.path);
      issues.push(issue);
      presentItems.push({
        name: meta.name,
        action: "list",
        status: "blocked",
        message: asErrorMessage(error),
        errors: [issue],
      });
    }
  }
  const observed = new Set(presentItems.map((item) => item.name));
  for (const name of requested ?? Object.keys(lock.skills)) {
    if (observed.has(name)) continue;
    const target = safeChild(canonical.path, name, "canonical skill");
    const relevant = issues.filter(
      (issue) =>
        issue.phase === "scan" &&
        issue.path !== undefined &&
        (issue.path === target ||
          issue.path.startsWith(target + path.sep) ||
          target.startsWith(issue.path + path.sep)),
    );
    const issue =
      relevant[0] ??
      readIssue(
        new SkillHubError({ code: "E_NOT_FOUND", message: "canonical Skill 未发现" }),
        "local",
        name,
        target,
      );
    if (!relevant.length) issues.push(issue);
    presentItems.push({
      name,
      action: "list",
      status: relevant.length ? "blocked" : "missing",
      source: lock.skills[name] ? sourceLabel(lock.skills[name]!) : undefined,
      message: issue.message,
      errors: relevant.length ? relevant : [issue],
    });
  }
  return {
    action: "list",
    dryRun: true,
    canonicalDir: canonical.path,
    lockPath,
    items: presentItems.sort((a, b) => a.name.localeCompare(b.name)),
    skills: skills.sort((a, b) => a.name.localeCompare(b.name)),
    complete: issues.length === 0,
    issues,
  };
}
