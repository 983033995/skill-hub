import { auditSkillTree, type SkillAuditResult } from "@skill-hub/core";
import { SkillHubError } from "@skill-hub/shared";
import { suggestSkillNames } from "../suggest.js";
import { loadHubSkills } from "./load.js";

export interface SkillAuditReport {
  generatedAt: string;
  skills: SkillAuditResult[];
  summary: {
    skills: number;
    passed: number;
    failed: number;
    incomplete: number;
    critical: number;
    high: number;
    warning: number;
    info: number;
    filesScanned: number;
    bytesScanned: number;
  };
}

/**
 * 对 Hub 中的 Skill 做只读静态审计：不执行脚本、不联网、不修改 catalog。
 * `failOn` 由 CLI 决定退出码；服务层逐项报告失败与不完整的扫描。
 */
export async function skillAudit(
  options: {
    name?: string;
    catalogPath?: string;
    configPath?: string;
    maxFileBytes?: number;
    maxDepth?: number;
  } = {},
): Promise<SkillAuditReport> {
  const { skills } = await loadHubSkills({
    catalogPath: options.catalogPath,
    configPath: options.configPath,
  });
  const name = options.name?.trim();
  const selected = name
    ? skills.filter((skill) => skill.name === name)
    : skills.slice().sort((a, b) => a.name.localeCompare(b.name));
  if (name && selected.length === 0) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: `skill 不存在: ${name}`,
      details: { name, suggestions: suggestSkillNames(name, skills) },
    });
  }
  const settled = await Promise.allSettled(
    selected.map((skill) =>
      auditSkillTree(skill.path, {
        name: skill.name,
        maxFileBytes: options.maxFileBytes,
        maxDepth: options.maxDepth,
      }),
    ),
  );
  const audited = settled.map((result, index): SkillAuditResult => {
    if (result.status === "fulfilled") return result.value;
    const error: unknown = result.reason;
    // Scan limits are shared request parameters, not failures of individual Skills.
    if (error instanceof SkillHubError && error.code === "E_CONFIG") throw error;
    const skill = selected[index]!;
    const inaccessible = error instanceof SkillHubError && error.code === "E_PATH";
    return {
      name: skill.name,
      path: skill.path,
      scannedAt: new Date().toISOString(),
      passed: false,
      complete: false,
      findings: [
        {
          ruleId: "audit-error",
          severity: "high",
          message: inaccessible ? "Skill 路径无法访问或已变更，审计未完成" : "无法完成 Skill 扫描",
          file: ".",
          line: 1,
          excerpt: "[内容省略]",
        },
      ],
      summary: { critical: 0, high: 1, warning: 0, info: 0, filesScanned: 0, bytesScanned: 0 },
    };
  });
  const summary = audited.reduce<SkillAuditReport["summary"]>(
    (acc, result) => {
      acc.skills += 1;
      if (result.passed) acc.passed += 1;
      else acc.failed += 1;
      if (!result.complete) acc.incomplete += 1;
      acc.critical += result.summary.critical;
      acc.high += result.summary.high;
      acc.warning += result.summary.warning;
      acc.info += result.summary.info;
      acc.filesScanned += result.summary.filesScanned;
      acc.bytesScanned += result.summary.bytesScanned;
      return acc;
    },
    {
      skills: 0,
      passed: 0,
      failed: 0,
      incomplete: 0,
      critical: 0,
      high: 0,
      warning: 0,
      info: 0,
      filesScanned: 0,
      bytesScanned: 0,
    },
  );
  return { generatedAt: new Date().toISOString(), skills: audited, summary };
}
