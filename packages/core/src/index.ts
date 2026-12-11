/**
 * @skill-hub/core — Skill 解析、扫描、冲突与 catalog。
 */

export type {
  Catalog,
  CatalogSkillEntry,
  Conflict,
  ConflictVariant,
  ScanOptions,
  SkillMeta,
  SkillProvenance,
  SkillScope,
  SkillSourceType,
  SkillStatus,
} from "./types.js";

export { sha256Content } from "./hash.js";
export { estimateContext } from "./context-cost.js";
export { findLintSkillDirectories, lintSkills, readLocalSkillManifest } from "./lint.js";
export type { SkillLintFinding } from "./lint.js";
export type { ContextEstimate } from "./context-cost.js";
export { appendUsage, readUsageReport, resolveUsageLog } from "./usage.js";
export type { SkillUsageEvent, UsageOrigin } from "./usage.js";
export { appendEvalAdoption, appendEvalSearch, clearEvalCapture } from "./eval-capture.js";
export type { EvalSearchRef } from "./eval-capture.js";
export { hashSkillTree, inspectSkillTree } from "./tree.js";
export type { SkillTreeEntry } from "./tree.js";
export { auditSkillTree } from "./audit.js";
export type {
  AuditSeverity,
  AuditSkillOptions,
  SkillAuditFinding,
  SkillAuditResult,
  SkillAuditSummary,
} from "./audit.js";
export { loadExternalScanner } from "./external-scanner.js";
export type {
  ExternalScanner, ExternalScannerExecutor, ExternalScannerResult,
} from "./external-scanner.js";
export { assertManagedAudit, createManagedAuditGate, recheckAuditedTree } from "./managed/audit-gate.js";
export type {
  ManagedAuditGate, ManagedAuditOverride, ManagedAuditSummary, ManagedAuditTarget,
} from "./managed/audit-gate.js";
export { inspectTakeover } from "./takeover.js";
export { inspectSourceReport, validateReportName } from "./source-report.js";
export { manageSkills, MANAGED_LOCK_FILENAME } from "./managed.js";
export type {
  ManagedAction,
  ManagedReadIssue,
  ManagedFileChange,
  ManageSkillItem,
  ManageSkillsOptions,
  ManageSkillsResult,
} from "./managed.js";
export { previewExternalLock } from "./external-lock.js";
export type {
  ExternalLockFormat,
  ExternalLockHash,
  ExternalLockPreview,
  ExternalLockPreviewEntry,
  ExternalLockPreviewIssue,
  ExternalLockPreviewOptions,
} from "./external-lock.js";
export type { TakeoverRoot } from "./takeover.js";
export { splitFrontmatter } from "./frontmatter.js";
export { parseSkillMd } from "./parse.js";
export { scanSkills } from "./scan.js";
export { agentSkillSources, resolveExplicitAgentSkillSource } from "./agent-sources.js";
export {
  detectConflicts,
  effectiveSkillScope,
  mergeSkillMetas,
  selectPreferredSkill,
} from "./conflict.js";
export {
  archiveCatalogSkills,
  buildCatalog,
  catalogHash,
  catalogToSkillMetas,
  createEmptyCatalog,
  isArchivedSkill,
  parseCatalogJson,
  readCatalog,
  skillMetaToCatalogEntry,
  unarchiveCatalogSkills,
  upsertSkills,
  updateCatalog,
  writeCatalog,
} from "./catalog.js";
export type { CatalogArchiveOptions } from "./catalog.js";

export { appendHistory, appendHistoryBatch, historyForSkill, readHistory } from "./history.js";
export type { SkillHistoryEntry, SkillHistoryType } from "./history.js";

export {
  defaultHubConfig,
  loadHubConfig,
  parseHubConfigYaml,
  resolveHubConfigPaths,
  sourceMappingToProvenance,
} from "./config.js";

export { assertSkillInsideCanonical, materializeToCanonical } from "./materialize.js";
export type { MaterializeOptions, MaterializeResult } from "./materialize.js";

/** @deprecated 脚手架兼容 */
export function corePlaceholder(): string {
  return "skill-hub/core depends on skill-hub/shared";
}
