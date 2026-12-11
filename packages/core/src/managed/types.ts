import type { SkillTreeEntry } from "../tree.js";
import type { SkillMeta } from "../types.js";
import type { ManagedAuditOverride, ManagedAuditSummary } from "./audit-gate.js";

export type ManagedSourceType = "local" | "github";

export type ManagedAction =
  "install" | "update" | "list" | "check-updates" | "adopt" | "rollback" | "migrate-source";

/** Diagnostics for read-only observations; failures never imply an empty/unchanged source. */
export interface ManagedReadIssue {
  phase: "scan" | "local" | "upstream" | "lock" | "cleanup";
  code: string;
  message: string;
  name?: string;
  path?: string;
  hint?: string;
}

/** 单 Skill 的可复现来源。Git commit 只在 github 来源上有值。 */
export interface ManagedSourceLock {
  type: ManagedSourceType;
  /** 本地来源根目录（可以是用户显式配置的根 symlink）。 */
  path?: string;
  /** 仅允许规范化后的 https://github.com/owner/repo.git。 */
  url?: string;
  /** Git ref；未显式指定时为 HEAD。 */
  ref?: string;
  /** Git checkout 的实际 commit。 */
  commit?: string;
  /** 相对于 path 或仓库根的 skill 目录。单 skill 根为 `.`。 */
  subpath: string;
  /** 可选的逻辑基底 Skill 名；仅表示 provenance 关系，不执行合并。 */
  overlayOf?: string;
  /** SKILL.md、附件、空目录和执行位的完整树 hash。 */
  treeHash: string;
}

export interface ManagedLockFile {
  version: 1;
  skills: Record<string, ManagedSourceLock>;
}

export interface ManageSkillsOptions {
  action: ManagedAction;
  /** install/adopt/migrate-source 必需；本地路径、GitHub HTTPS URL 或 owner/repo。 */
  source?: string;
  /** 为空时选择来源扫描到的全部 skill。 */
  names?: string[];
  /** 仅 GitHub 来源可用；update 不允许改写已锁定的 ref。 */
  ref?: string;
  /** install/adopt 单个 fork 时记录逻辑基底；不做自动合并。 */
  overlayOf?: string;
  /** rollback 必需：本机 managed backups/<batch>/<skill> 中的精确备份目录。 */
  backupPath?: string;
  /** Required for update/migrate-source writes; obtained from a matching dry-run preview. */
  planToken?: string;
  canonicalDir: string;
  stateDir: string;
  /** 默认 true；dry-run 不写 hub、state 或 Agent 目录。 */
  dryRun?: boolean;
  /** Explicitly accept complete high/critical findings; incomplete audits always block. */
  allowAuditRisk?: boolean;
}

export interface ManagedFileChange {
  path: string;
  change: "added" | "removed" | "modified";
  before?: SkillTreeEntry;
  after?: SkillTreeEntry;
}

export interface ManageSkillItem {
  name: string;
  action:
    | "install"
    | "update"
    | "adopt"
    | "noop"
    | "list"
    | "check-updates"
    | "rollback"
    | "migrate-source";
  status:
    | "planned"
    | "applied"
    | "unchanged"
    | "present"
    | "missing"
    | "modified"
    | "unmanaged"
    | "blocked";
  source?: string;
  sourceTreeHash?: string;
  currentTreeHash?: string;
  backupPath?: string;
  message?: string;
  localStatus?: "clean" | "modified" | "missing" | "blocked" | "unmanaged";
  upstreamStatus?: "changed" | "unchanged" | "unknown";
  /** Compared with the installed source-lock baseline, independently of local edits. */
  updateAvailable?: boolean | null;
  /** Current observation blocks an update; false is not an apply authorization/plan. */
  applyBlocked?: boolean;
  lockedTreeHash?: string;
  currentRevision?: string | null;
  upstreamRevision?: string | null;
  checkedAt?: string;
  errors?: ManagedReadIssue[];
  changes?: ManagedFileChange[];
  /** Metadata-only source changes may have an empty file Diff. */
  sourceLockChanged?: boolean;
  previousSource?: ManagedSourceLock;
  nextSource?: ManagedSourceLock;
  audit?: ManagedAuditSummary;
  auditOverride?: ManagedAuditOverride;
}

export interface ManageSkillsResult {
  action: ManagedAction;
  dryRun: boolean;
  canonicalDir: string;
  lockPath: string;
  items: ManageSkillItem[];
  skills: SkillMeta[];
  /** Present on list/check-updates. Local modifications are known states, not read errors. */
  complete?: boolean;
  issues?: ManagedReadIssue[];
  planToken?: string;
}

export interface SourceSkill {
  name: string;
  skillPath: string;
  meta: SkillMeta;
  lock: ManagedSourceLock;
}

export interface ExistingSkill {
  path: string;
  treeHash: string;
}

export interface PlannedSkill {
  source: SourceSkill;
  destination: string;
  existing?: ExistingSkill;
  operation: "install" | "update" | "adopt" | "noop" | "migrate-source";
  previousLock?: ManagedSourceLock;
  changes?: ManagedFileChange[];
  audit?: ManagedAuditSummary;
}

export interface GitCheckout {
  root: string;
  url: string;
  ref: string;
  commit: string;
  cleanup: () => Promise<void>;
}
