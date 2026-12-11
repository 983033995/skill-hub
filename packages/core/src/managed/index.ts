/**
 * 来源可追踪的 canonical Skill 安装与更新。
 *
 * 本模块只管理 canonical store 和 stateDir；绝不修改各 Agent 的 skills 目录。
 * 默认 dry-run，真实写入通过 staging + backup + 原子 rename 完成。
 */

import { assertManagedAudit, createManagedAuditGate, inspectManagedPlan } from "./audit-gate.js";
import {
  configError,
  ensureRoot,
  normalizeRequestedNames,
  pathError,
  rootForRead,
  safeChild,
} from "./helpers.js";
import { MANAGED_LOCK_FILENAME, readManagedLock, withStateLock } from "./lock-store.js";
import {
  checkUpdatePlanToken,
  planAdopt,
  planInstall,
  planRollback,
  planSourceMigration,
  planUpdate,
  resultFromPlan,
  updatePlanToken,
} from "./plan.js";
import { checkManagedUpdates, listManagedSkills } from "./read-status.js";
import { sourcesForInstall } from "./source.js";
import { applyPlan } from "./transaction.js";
import type { ManageSkillsOptions, ManageSkillsResult, PlannedSkill, SourceSkill } from "./types.js";

export type {
  ManagedAction,
  ManagedReadIssue,
  ManagedSourceLock,
  ManagedLockFile,
  ManageSkillsOptions,
  ManagedFileChange,
  ManageSkillItem,
  ManageSkillsResult,
} from "./types.js";
export { rejectCanonicalGitMetadata, inspectCanonicalSkill } from "./canonical.js";
export { sourceForLockedSkill } from "./source.js";
export {
  MANAGED_LOCK_FILENAME,
  readManagedLock,
  inspectManagedLockForReport,
} from "./lock-store.js";
export type { ManagedLockInspection } from "./lock-store.js";

/**
 * 安装、更新、列出、回滚或显式 adopt canonical Skill。
 *
 * `install`/`adopt` 要求 source；`update` 只使用 state lock 中的来源，
 * 以避免调用方在同名 skill 上偷偷更换来源。
 */
export async function manageSkills(options: ManageSkillsOptions): Promise<ManageSkillsResult> {
  if (
    !["install", "update", "list", "check-updates", "adopt", "rollback", "migrate-source"].includes(
      options.action,
    )
  ) {
    throw configError("未知 managed action", { action: options.action });
  }
  const requested = normalizeRequestedNames(options.names);
  const dryRun = options.dryRun ?? true;
  if (
    options.planToken !== undefined &&
    (!["update", "migrate-source"].includes(options.action) ||
      !/^sha256:[0-9a-f]{64}$/.test(options.planToken))
  ) {
    throw configError("planToken 仅适用于 update/migrate-source，且必须是预览返回的 sha256 指纹");
  }
  if (
    ["update", "migrate-source"].includes(options.action) &&
    !dryRun &&
    options.planToken === undefined
  ) {
    throw configError(`${options.action} 写入需要预览的 planToken；先预览，再传 --plan-token`);
  }
  if (
    options.action === "check-updates" &&
    (!dryRun ||
      options.source !== undefined ||
      options.ref !== undefined ||
      options.backupPath !== undefined)
  ) {
    throw configError("check-updates 只读，且只能使用 managed lock 中的来源与 ref");
  }
  const canonical = await rootForRead(options.canonicalDir, "canonicalDir");
  const state = await rootForRead(options.stateDir, "stateDir");

  if (
    options.overlayOf !== undefined &&
    options.action !== "install" &&
    options.action !== "adopt"
  ) {
    throw configError("--overlay-of 仅适用于 install/adopt");
  }

  if (options.action === "list") {
    const lock = await readManagedLock(state.path);
    return listManagedSkills(canonical, state.path, lock, requested);
  }
  if (options.action === "check-updates") {
    const lock = await readManagedLock(state.path);
    return checkManagedUpdates(canonical, state.path, lock, requested);
  }
  if (options.action === "update" && (options.source !== undefined || options.ref !== undefined)) {
    throw configError("update 只能使用 managed lock 中的来源与 ref");
  }
  if (
    options.action === "migrate-source" &&
    (!options.source || requested?.length !== 1 || options.backupPath !== undefined)
  ) {
    throw configError("migrate-source 需要一个 managed Skill 名称和显式 source，不接受 backupPath");
  }
  if ((options.action === "install" || options.action === "adopt") && !options.source) {
    throw configError(`${options.action} 需要 source`);
  }
  if (options.action === "rollback") {
    if (options.source !== undefined || options.ref !== undefined) {
      throw configError("rollback 不接受 source 或 ref");
    }
    if (requested?.length !== 1) {
      throw configError("rollback 一次只接受一个 Skill name");
    }
    if (!options.backupPath) {
      throw configError("rollback 需要 --from <managed backup skill path>");
    }
  }

  const allowAuditRisk = options.allowAuditRisk === true;
  const gate = options.action === "install" || options.action === "adopt" || options.action === "update"
    ? createManagedAuditGate(allowAuditRisk) : undefined;
  const planIncoming = options.action === "adopt" ? planAdopt : planInstall;
  const inspectIncoming = async (plan: PlannedSkill[]) => {
    await inspectManagedPlan(plan, gate!);
    if (!dryRun) assertManagedAudit(plan.map((item) => item.audit!));
  };

  if (dryRun) {
    const lock = await readManagedLock(state.path);
    if (options.action === "update" || options.action === "migrate-source") {
      if (!canonical.exists) throw pathError("canonicalDir 不存在", { path: canonical.path });
      const update =
        options.action === "update"
          ? await planUpdate(requested, lock, canonical.path)
          : await planSourceMigration(options, lock, canonical.path, state.path);
      try {
        if (gate) await inspectIncoming(update.plan);
        const planToken = updatePlanToken(
          update.plan,
          lock,
          canonical.path,
          state.path,
          options.action,
          allowAuditRisk,
        );
        checkUpdatePlanToken(options.planToken, planToken);
        return {
          ...(await resultFromPlan(
            options.action,
            true,
            canonical.path,
            safeChild(state.path, MANAGED_LOCK_FILENAME, "managed lock"),
            update.plan,
          )),
          planToken,
        };
      } finally {
        await update.cleanup();
      }
    }
    if (options.action === "rollback") {
      if (!canonical.exists) throw pathError("canonicalDir 不存在", { path: canonical.path });
      const plan = await planRollback(
        requested![0]!,
        options.backupPath!,
        lock,
        canonical.path,
        state.path,
      );
      return resultFromPlan(
        "rollback",
        true,
        canonical.path,
        safeChild(state.path, MANAGED_LOCK_FILENAME, "managed lock"),
        [plan],
      );
    }
    const sources = await sourcesForInstall(
      options.source!,
      options.ref,
      requested,
      options.overlayOf,
    );
    try {
      const plan = await planIncoming(sources.skills, lock, canonical.path);
      await inspectIncoming(plan);
      return resultFromPlan(
        options.action,
        true,
        canonical.path,
        safeChild(state.path, MANAGED_LOCK_FILENAME, "managed lock"),
        plan,
      );
    } finally {
      await sources.cleanup();
    }
  }

  if (options.action === "install" || options.action === "adopt") {
    const action = options.action;
    const sources = await sourcesForInstall(options.source!, options.ref, requested, options.overlayOf);
    try {
      const plan = await planIncoming(sources.skills, await readManagedLock(state.path), canonical.path);
      await inspectIncoming(plan);
      return await withStateLock(options.stateDir, async (stateRoot) => {
        const canonicalRoot = await ensureRoot(options.canonicalDir, "canonicalDir");
        const lock = await readManagedLock(stateRoot);
        const lockedPlan = await planIncoming(sources.skills, lock, canonicalRoot);
        const audited = new Map<SourceSkill, PlannedSkill>(plan.map((item) => [item.source, item]));
        for (const item of lockedPlan) item.audit = audited.get(item.source)!.audit;
        return applyPlan(action, lockedPlan, lock, canonicalRoot, stateRoot, gate);
      });
    } finally {
      await sources.cleanup();
    }
  }

  return withStateLock(options.stateDir, async (stateRoot) => {
    const canonicalRoot = await ensureRoot(options.canonicalDir, "canonicalDir");
    const lock = await readManagedLock(stateRoot);
    if (options.action === "update" || options.action === "migrate-source") {
      const update =
        options.action === "update"
          ? await planUpdate(requested, lock, canonicalRoot)
          : await planSourceMigration(options, lock, canonicalRoot, stateRoot);
      try {
        if (gate) await inspectManagedPlan(update.plan, gate);
        const planToken = updatePlanToken(
          update.plan,
          lock,
          canonicalRoot,
          stateRoot,
          options.action,
          allowAuditRisk,
        );
        if (gate) assertManagedAudit(update.plan.map((item) => item.audit!));
        checkUpdatePlanToken(options.planToken, planToken);
        return {
          ...(await applyPlan(options.action, update.plan, lock, canonicalRoot, stateRoot, gate)),
          planToken,
        };
      } finally {
        await update.cleanup();
      }
    }
    if (options.action === "rollback") {
      const plan = await planRollback(
        requested![0]!,
        options.backupPath!,
        lock,
        canonicalRoot,
        stateRoot,
      );
      return await applyPlan("rollback", [plan], lock, canonicalRoot, stateRoot);
    }
    throw configError("未知 managed 写入操作", { action: options.action });
  });
}
