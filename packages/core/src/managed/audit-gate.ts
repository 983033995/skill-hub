import { createHash } from "node:crypto";
import { SkillHubError } from "@skill-hub/shared";
import {
  auditSkillTree,
  STATIC_AUDIT_VERSION,
  type SkillAuditFinding,
  type SkillAuditSummary,
} from "../audit.js";
import { loadExternalScanner } from "../external-scanner.js";
import { hashSkillTree } from "../tree.js";
import type { PlannedSkill } from "./types.js";

export interface ManagedAuditSummary {
  name: string;
  treeHash: string | null;
  auditDigest: string;
  policy: string;
  complete: boolean;
  blocked: boolean;
  canOverride: boolean;
  summary: SkillAuditSummary;
  findings: SkillAuditFinding[];
  auditOverride?: ManagedAuditOverride;
}

export interface ManagedAuditOverride {
  treeHash: string;
  auditDigest: string;
  counts: Pick<SkillAuditSummary, "critical" | "high" | "warning" | "info">;
  rules: string[];
}

export interface ManagedAuditTarget {
  name: string;
  path: string;
  treeHash?: string;
}

function finding(ruleId: string, message: string): SkillAuditFinding {
  return { ruleId, severity: "warning", message, file: ".", line: 1, excerpt: "[内容省略]" };
}

function conclude(
  name: string,
  treeHash: string | null,
  policy: string,
  complete: boolean,
  input: SkillAuditFinding[],
  allowAuditRisk: boolean,
  filesScanned: number,
  bytesScanned: number,
): ManagedAuditSummary {
  const summary: SkillAuditSummary = {
    critical: 0,
    high: 0,
    warning: 0,
    info: 0,
    filesScanned,
    bytesScanned,
  };
  const key = (item: SkillAuditFinding) =>
    JSON.stringify([item.ruleId, item.severity, item.file, item.line]);
  const findings = [...input].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  for (const item of findings) summary[item.severity]++;
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        treeHash,
        policy,
        complete,
        summary,
        findings: findings.map(key),
      }),
    )
    .digest("hex");
  const auditDigest = `sha256:${digest}`;
  const canOverride = complete && (summary.high > 0 || summary.critical > 0);
  const blocked = !complete || (canOverride && !allowAuditRisk);
  const { critical, high, warning, info } = summary;
  return {
    name,
    treeHash,
    policy,
    complete,
    blocked,
    canOverride,
    auditDigest,
    summary,
    findings,
    ...(canOverride && allowAuditRisk && treeHash
      ? {
          auditOverride: {
            treeHash,
            auditDigest,
            counts: { critical, high, warning, info },
            rules: [
              ...new Set(
                findings
                  .filter((item) => item.severity === "high" || item.severity === "critical")
                  .map((item) => item.ruleId),
              ),
            ].sort(),
          },
        }
      : {}),
  };
}

async function currentTreeHash(path: string): Promise<string | null> {
  return hashSkillTree(path).catch(() => null);
}

export function createManagedAuditGate(allowAuditRisk = false) {
  const external = loadExternalScanner();
  const policy = `managed-audit-v1/${STATIC_AUDIT_VERSION}/${external?.version ?? "off"}`;
  async function inspect(target: ManagedAuditTarget): Promise<ManagedAuditSummary> {
    const before = await currentTreeHash(target.path);
    const expected = target.treeHash ?? before;
    const local = await auditSkillTree(target.path, { name: target.name }).catch(() => undefined);
    const findings = [...(local?.findings ?? [])];
    let complete = local?.complete === true;
    if (!local) findings.push(finding("static-audit-incomplete", "无法完成 Skill 静态审计"));
    if (!before || before !== expected || (await currentTreeHash(target.path)) !== before) {
      complete = false;
      findings.push(finding("audit-tree-changed", "无法确认审计目标与预期的 Skill 树一致"));
    }
    if (complete && before && external) {
      const scanned = await external.scan(target.path, before);
      findings.push(...scanned.findings);
      complete = scanned.complete;
      if ((await currentTreeHash(target.path)) !== before) {
        complete = false;
        findings.push(finding("audit-tree-changed", "外置审计期间 Skill 树发生变化"));
      }
    }
    return conclude(
      target.name,
      expected,
      policy,
      complete,
      findings,
      allowAuditRisk === true,
      local?.summary.filesScanned ?? 0,
      local?.summary.bytesScanned ?? 0,
    );
  }

  async function verify(path: string, expected: ManagedAuditSummary): Promise<void> {
    const actual = await inspect({
      name: expected.name,
      path,
      treeHash: expected.treeHash ?? undefined,
    });
    assertManagedAudit([actual]);
    if (actual.auditDigest !== expected.auditDigest) rejectChangedAudit(expected);
  }

  return { inspect, verify };
}

export type ManagedAuditGate = ReturnType<typeof createManagedAuditGate>;

export async function inspectManagedPlan(
  plan: PlannedSkill[],
  gate: ManagedAuditGate,
): Promise<void> {
  for (const item of plan) {
    item.audit = await gate.inspect({
      name: item.source.name,
      path: item.operation === "adopt" ? item.destination : item.source.skillPath,
      treeHash: item.source.lock.treeHash,
    });
  }
}

export function assertManagedAudit(items: ManagedAuditSummary[]): void {
  const blocked = items.filter((item) => !item.complete || item.blocked);
  if (blocked.length) throw auditBlockError(blocked);
}

function auditBlockError(blocked: ManagedAuditSummary[]): SkillHubError {
  const complete = blocked.every((item) => item.complete);
  const summary: SkillAuditSummary = {
    critical: 0,
    high: 0,
    warning: 0,
    info: 0,
    filesScanned: 0,
    bytesScanned: 0,
  };
  for (const item of blocked) {
    for (const key of Object.keys(summary) as Array<keyof SkillAuditSummary>) {
      summary[key] += item.summary[key];
    }
  }
  return new SkillHubError({
    code: "E_CONFLICT",
    message: complete ? "审计发现高风险，已停止写入" : "审计不完整或已变化，已停止写入",
    details: {
      reason: "audit_blocked",
      complete,
      canOverride: complete && blocked.every((item) => item.canOverride),
      summary,
      items: blocked,
    },
  });
}

function rejectChangedAudit(expected: ManagedAuditSummary): never {
  const changed = conclude(
    expected.name,
    expected.treeHash,
    expected.policy,
    false,
    [finding("audit-result-changed", "发布前审计结论发生变化，请重新预览")],
    false,
    0,
    0,
  );
  throw auditBlockError([changed]);
}

/** Recheck the approved bytes after other I/O and immediately before publishing. */
export async function recheckAuditedTree(path: string, audit: ManagedAuditSummary): Promise<void> {
  if (!audit.treeHash || (await currentTreeHash(path)) !== audit.treeHash)
    rejectChangedAudit(audit);
}

export function isManagedAuditBlock(error: unknown): error is SkillHubError {
  return (
    error instanceof SkillHubError &&
    error.code === "E_CONFLICT" &&
    error.details?.reason === "audit_blocked"
  );
}
