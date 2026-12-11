import { mkdir, mkdtemp, realpath, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { SkillHubError } from "@skill-hub/shared";
import { hashSkillTree } from "../tree.js";
import { assertManagedAudit, recheckAuditedTree, type ManagedAuditGate } from "./audit-gate.js";
import { backupExistingSkills } from "./backup.js";
import {
  copySkillTree,
  inspectCanonicalSkill,
  moveRootGitMetadata,
  rejectCanonicalGitMetadata,
} from "./canonical.js";
import {
  asErrorMessage,
  conflictError,
  directoryExists,
  ensureDirectDirectory,
  isErrno,
  isInside,
  pathError,
  pathExists,
  safeChild,
} from "./helpers.js";
import { MANAGED_LOCK_FILENAME, recheckManagedLock, writeManagedLock } from "./lock-store.js";
import { resultFromPlan } from "./plan.js";
import type { ManagedAction, ManagedLockFile, ManageSkillsResult, PlannedSkill } from "./types.js";

async function removeGeneratedDirectory(
  root: string | undefined,
  marker: string,
  trees: Map<string, string>,
): Promise<void> {
  if (!root) return;
  if (!path.basename(root).startsWith(marker)) {
    throw new SkillHubError({
      code: "E_INTERNAL",
      message: "拒绝删除非受管临时目录",
      details: { root },
    });
  }
  // Delete only known payload snapshots after revalidation. Unknown/concurrently
  // edited content and any Git metadata must remain available for manual recovery.
  for (const [tree, expected] of trees) {
    if (!(await pathExists(tree))) continue;
    if (!isInside(root, tree) || !(await directoryExists(tree))) {
      throw conflictError("事务快照不是受管目录，保留恢复证据", { path: tree });
    }
    await rejectCanonicalGitMetadata(tree, path.basename(tree), false);
    if ((await hashSkillTree(tree)) !== expected) {
      throw conflictError("事务快照被并发修改，保留恢复证据", { path: tree });
    }
    await rm(tree, { recursive: true });
  }
  for (const name of ["staging", "rollback", "failed"]) {
    try {
      await rmdir(path.join(root, name));
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
  try {
    await rmdir(root);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
}

async function stageChanges(
  canonicalRoot: string,
  plan: PlannedSkill[],
): Promise<{
  transactionRoot?: string;
  staged: Map<string, string>;
  cleanupTrees: Map<string, string>;
}> {
  const changes = plan.filter(
    (entry) => entry.operation === "install" || entry.operation === "update",
  );
  for (const entry of changes) {
    const source = await realpath(entry.source.skillPath);
    if (isInside(source, canonicalRoot)) throw pathError("canonical 不得位于 Skill 来源内部");
  }
  if (changes.length === 0) return { staged: new Map(), cleanupTrees: new Map() };
  const transactionRoot = await mkdtemp(path.join(canonicalRoot, ".managed-txn-"));
  const stagingRoot = safeChild(transactionRoot, "staging", "managed staging");
  await mkdir(stagingRoot, { recursive: false, mode: 0o700 });
  const staged = new Map<string, string>();
  const cleanupTrees = new Map<string, string>();
  try {
    for (const entry of changes) {
      const stagedPath = safeChild(stagingRoot, entry.source.name, "managed staged skill");
      await copySkillTree(entry.source.skillPath, stagedPath);
      const stagedHash = await hashSkillTree(stagedPath);
      cleanupTrees.set(stagedPath, stagedHash);
      if (stagedHash !== entry.source.lock.treeHash) {
        if (entry.audit) await recheckAuditedTree(stagedPath, entry.audit);
        throw new SkillHubError({
          code: "E_SYNC",
          message: "staging 后的 Skill tree hash 不一致",
          details: {
            name: entry.source.name,
            expected: entry.source.lock.treeHash,
            actual: stagedHash,
          },
        });
      }
      staged.set(entry.source.name, stagedPath);
    }
    return { transactionRoot, staged, cleanupTrees };
  } catch (error) {
    try {
      await removeGeneratedDirectory(transactionRoot, ".managed-txn-", cleanupTrees);
    } catch (cleanupError) {
      throw new SkillHubError({
        code: "E_SYNC",
        message: "managed staging 失败且清理不完整，保留事务目录",
        details: {
          transactionRoot,
          originalError: asErrorMessage(error),
          cleanupError: asErrorMessage(cleanupError),
        },
      });
    }
    throw error;
  }
}

async function recheckPlanBeforeReplace(
  canonicalRoot: string,
  plan: PlannedSkill[],
): Promise<void> {
  for (const entry of plan) {
    if (entry.existing) {
      await rejectCanonicalGitMetadata(entry.destination, entry.source.name);
      const current = await inspectCanonicalSkill(canonicalRoot, entry.source.name);
      if (!current || !entry.existing || current.treeHash !== entry.existing.treeHash) {
        throw conflictError("canonical Skill 在更新期间发生变化", { name: entry.source.name });
      }
      continue;
    }
    if (entry.operation === "install") {
      const current = await inspectCanonicalSkill(canonicalRoot, entry.source.name);
      if (current) {
        throw conflictError("canonical Skill 在安装期间已出现同名目录", {
          name: entry.source.name,
        });
      }
    }
  }
}

interface AppliedChange {
  entry: PlannedSkill;
  previousPath?: string;
  stagedPath?: string;
  published?: boolean;
  previousMoved?: boolean;
}

async function rollbackChanges(
  transactionRoot: string,
  applied: AppliedChange[],
  cleanupTrees: Map<string, string>,
): Promise<void> {
  const failedRoot = safeChild(transactionRoot, "failed", "managed failed staging");
  await ensureDirectDirectory(failedRoot, "managed failed staging");
  for (const [index, change] of [...applied].reverse().entries()) {
    const destination = change.entry.destination;
    const failedPath = safeChild(
      failedRoot,
      `${index}-${change.entry.source.name}`,
      "managed failed Skill",
    );
    if (await pathExists(failedPath)) {
      throw conflictError("恢复目录已存在同名内容，保留事务与恢复证据", {
        name: change.entry.source.name,
        path: failedPath,
      });
    }

    if (change.previousPath) {
      // A pre-replace check/rename can fail before this target was touched.
      if (!change.previousMoved) continue;
      const oldTreeExists = await directoryExists(change.previousPath);
      const newTreeExists = await directoryExists(destination);
      if (!oldTreeExists) {
        throw conflictError("恢复期间原 canonical 目录缺失，保留事务与恢复证据", {
          name: change.entry.source.name,
          path: change.previousPath,
        });
      }
      if (newTreeExists) {
        if (!change.published) {
          throw conflictError("恢复期间 canonical 目标被并发创建，保留事务与恢复证据", {
            name: change.entry.source.name,
            path: destination,
          });
        }
        const currentHash = await hashSkillTree(destination);
        if (currentHash !== change.entry.source.lock.treeHash) {
          throw conflictError("恢复期间 canonical Skill 被并发修改，保留事务与恢复证据", {
            name: change.entry.source.name,
            expectedTreeHash: change.entry.source.lock.treeHash,
            actualTreeHash: currentHash,
          });
        }
        await rejectCanonicalGitMetadata(destination, change.entry.source.name);
        await moveRootGitMetadata(destination, change.previousPath);
        await rename(destination, failedPath);
        cleanupTrees.set(failedPath, change.entry.source.lock.treeHash);
      } else if (change.published) {
        throw conflictError("恢复期间 canonical 目标被并发删除，保留事务与恢复证据", {
          name: change.entry.source.name,
          path: destination,
        });
      }
      if (!change.published && change.stagedPath) {
        await moveRootGitMetadata(change.stagedPath, change.previousPath);
      }
      await rename(change.previousPath, destination);
    } else {
      const targetExists = await pathExists(destination);
      if (targetExists && !change.published) {
        throw conflictError("恢复期间 canonical 目标被并发创建，保留事务与恢复证据", {
          name: change.entry.source.name,
          path: destination,
        });
      }
      if (!targetExists && change.published) {
        throw conflictError("恢复期间 canonical 目标被并发删除，保留事务与恢复证据", {
          name: change.entry.source.name,
          path: destination,
        });
      }
      if (targetExists) {
        const currentHash = await hashSkillTree(destination);
        if (currentHash !== change.entry.source.lock.treeHash) {
          throw conflictError("恢复期间 canonical Skill 被并发修改，保留事务与恢复证据", {
            name: change.entry.source.name,
            expectedTreeHash: change.entry.source.lock.treeHash,
            actualTreeHash: currentHash,
          });
        }
        await rejectCanonicalGitMetadata(destination, change.entry.source.name, false);
        await rename(destination, failedPath);
        cleanupTrees.set(failedPath, change.entry.source.lock.treeHash);
      }
    }
  }
}

export async function applyPlan(
  action: ManagedAction,
  plan: PlannedSkill[],
  currentLock: ManagedLockFile,
  canonicalRoot: string,
  stateRoot: string,
  gate?: ManagedAuditGate,
): Promise<ManageSkillsResult> {
  const nextLock: ManagedLockFile = { version: 1, skills: { ...currentLock.skills } };
  for (const entry of plan) nextLock.skills[entry.source.name] = entry.source.lock;
  const lockPath = safeChild(stateRoot, MANAGED_LOCK_FILENAME, "managed lock");
  if (action === "install" || action === "adopt" || action === "update") {
    if (!gate || plan.some((item) => !item.audit)) {
      throw new SkillHubError({ code: "E_INTERNAL", message: "managed 写入缺少审计预检" });
    }
    assertManagedAudit(plan.map((item) => item.audit!));
  }

  const { transactionRoot, staged, cleanupTrees } = await stageChanges(canonicalRoot, plan);
  const applied: AppliedChange[] = [];
  let committed = false;
  let preserveTransaction = false;
  let failed = false;
  let failure: unknown;
  let result: ManageSkillsResult | undefined;
  let backups: { backupDir?: string; backupPaths: Map<string, string> } = {
    backupPaths: new Map(),
  };
  try {
    if (gate) {
      for (const entry of plan) {
        await gate.verify(staged.get(entry.source.name) ?? entry.destination, entry.audit!);
      }
    }
    await recheckPlanBeforeReplace(canonicalRoot, plan);
    if (action === "update" || action === "migrate-source" || action === "rollback")
      await recheckManagedLock(stateRoot, currentLock);
    backups = await backupExistingSkills(stateRoot, plan, currentLock);
    const rollbackRoot = transactionRoot
      ? safeChild(transactionRoot, "rollback", "managed rollback staging")
      : undefined;
    if (rollbackRoot) await mkdir(rollbackRoot, { recursive: true, mode: 0o700 });

    for (const entry of plan) {
      if (entry.operation !== "install" && entry.operation !== "update") continue;
      await recheckPlanBeforeReplace(canonicalRoot, [entry]);
      const stagedPath = staged.get(entry.source.name);
      if (!stagedPath) {
        throw new SkillHubError({
          code: "E_INTERNAL",
          message: "缺少 staged Skill",
          details: { name: entry.source.name },
        });
      }
      if (entry.operation === "install") {
        if (entry.audit) await recheckAuditedTree(stagedPath, entry.audit);
        const change: AppliedChange = { entry, stagedPath, published: false };
        applied.push(change);
        await rename(stagedPath, entry.destination);
        change.published = true;
        continue;
      }
      const previousPath = safeChild(rollbackRoot!, entry.source.name, "managed rollback Skill");
      const change: AppliedChange = { entry, previousPath, stagedPath, published: false };
      applied.push(change);
      await recheckPlanBeforeReplace(canonicalRoot, [entry]);
      await rename(entry.destination, previousPath);
      change.previousMoved = true;
      cleanupTrees.set(previousPath, entry.existing!.treeHash);
      await rejectCanonicalGitMetadata(previousPath, entry.source.name);
      if ((await hashSkillTree(previousPath)) !== entry.existing!.treeHash) {
        throw conflictError("canonical Skill 在替换期间发生变化，保留事务与恢复证据", {
          name: entry.source.name,
          path: previousPath,
        });
      }
      await moveRootGitMetadata(previousPath, stagedPath);
      if (entry.audit) await recheckAuditedTree(stagedPath, entry.audit);
      await rename(stagedPath, entry.destination);
      change.published = true;
    }
    if (action === "migrate-source") {
      await recheckPlanBeforeReplace(canonicalRoot, plan);
      for (const entry of plan) {
        if ((await hashSkillTree(entry.source.skillPath)) !== entry.source.lock.treeHash) {
          throw conflictError("新来源在迁移期间变化，请重新预览", { name: entry.source.name });
        }
      }
    }
    if (action === "update" || action === "migrate-source" || action === "rollback")
      await recheckManagedLock(stateRoot, currentLock);
    for (const entry of plan) {
      if (entry.audit && !staged.has(entry.source.name))
        await recheckAuditedTree(entry.destination, entry.audit);
    }
    await writeManagedLock(stateRoot, nextLock);
    committed = true;
    result = await resultFromPlan(
      action,
      false,
      canonicalRoot,
      lockPath,
      plan,
      backups.backupPaths,
    );
  } catch (error) {
    failed = true;
    failure = error;
    if (!committed && transactionRoot && applied.length) {
      try {
        await rollbackChanges(transactionRoot, applied, cleanupTrees);
      } catch (rollbackError) {
        preserveTransaction = true;
        failure = new SkillHubError({
          code: "E_SYNC",
          message: "managed 更新失败且恢复不完整，保留事务目录与备份",
          details: {
            transactionRoot,
            backupDir: backups.backupDir,
            originalError: asErrorMessage(error),
            rollbackError: asErrorMessage(rollbackError),
          },
        });
      }
    }
  }
  if (transactionRoot && !preserveTransaction) {
    try {
      await removeGeneratedDirectory(transactionRoot, ".managed-txn-", cleanupTrees);
    } catch (cleanupError) {
      throw new SkillHubError({
        code: "E_SYNC",
        message: committed
          ? "managed 已提交，但事务清理不完整，保留恢复证据"
          : "managed 失败且事务清理不完整，保留恢复证据",
        details: {
          committed,
          transactionRoot,
          backupDir: backups.backupDir,
          ...(failed ? { originalError: asErrorMessage(failure) } : {}),
          cleanupError: asErrorMessage(cleanupError),
        },
      });
    }
  }
  if (failed) throw failure;
  return result!;
}
