import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  inspectSourceReport,
  lintSkills,
  loadHubConfig,
  readUsageReport,
  resolveHubConfigPaths,
  validateReportName,
} from "@skill-hub/core";
import { getDefaultHubHome, hubLayout, resolveAbsolutePath, SkillHubError } from "@skill-hub/shared";
import { loadHubSkills } from "./hub-service/load.js";

type Report = Awaited<ReturnType<typeof readUsageReport>>;
type SourceReport = Awaited<ReturnType<typeof inspectSourceReport>>;

function compareCopy(
  copy: SourceReport["copies"]["items"][number],
  baseline: typeof copy | undefined,
) {
  if (copy.status === "hub_link" && copy.actual === baseline?.actual) return "hub-link";
  if (copy.treeHash && baseline?.treeHash) {
    return copy.treeHash === baseline.treeHash ? "identical" : "different";
  }
  if (copy.manifestHash && baseline?.manifestHash) {
    return copy.manifestHash === baseline.manifestHash ? "manifest-identical" : "different";
  }
  return "unknown";
}

export async function skillStale(
  options: { days?: number; now?: Date; catalogPath?: string; configPath?: string } = {},
) {
  const days = options.days ?? 42;
  const now = options.now ?? new Date();
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650 || !Number.isFinite(now.getTime())) {
    throw new SkillHubError({ code: "E_CONFIG", message: "days 须为 1 到 3650 的整数" });
  }
  const config = resolveHubConfigPaths(await loadHubConfig(options.configPath));
  const hubHome = getDefaultHubHome();
  const catalogPath = options.catalogPath
    ? resolveAbsolutePath(options.catalogPath)
    : hubLayout(hubHome).catalog;
  const { skills } = await loadHubSkills({
    catalogPath,
    skillsDir: config.canonical_dir,
  });
  const file = process.env.SKILL_HUB_USAGE_LOG;
  let usage: Report | undefined;
  let usageReason: "disabled" | "missing" | "incomplete" | "unreadable" | null = "disabled";
  if (file) {
    try {
      usage = await readUsageReport({ file, days, now });
      usageReason = !usage.exists ? "missing" : !usage.complete ? "incomplete" : null;
    } catch {
      usageReason = "unreadable";
    }
  }
  const counts = new Map<string, number>();
  for (const row of usage?.skills ?? []) {
    counts.set(row.name, (counts.get(row.name) ?? 0) + row.initialBodyReads);
  }
  const lowReads = (maximum: number) =>
    usageReason
      ? { status: "unknown" as const, items: null }
      : {
          status: "known" as const,
          items: skills
            .map(({ name }) => ({ name, initialBodyReads: counts.get(name) ?? 0 }))
            .filter((row) => row.initialBodyReads <= maximum),
        };
  const nativeCopies = [];
  const nativeIssues: Array<{ name: string; agentId?: string; code: string }> = [];
  for (const skill of skills) {
    try {
      validateReportName(skill.name);
    } catch {
      nativeIssues.push({ name: skill.name, code: "E_CONFIG" });
      continue;
    }
    const agents = [];
    for (const agent of config.agents.filter((entry) => entry.enabled)) {
      try {
        await lstat(path.join(agent.skills_dir, skill.name));
        agents.push(agent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          nativeIssues.push({ name: skill.name, agentId: agent.id, code: "E_PATH" });
        }
      }
    }
    if (!agents.length) continue;
    const report = await inspectSourceReport({
      name: skill.name,
      config: { ...config, agents, sources: [] },
      stateDir: hubHome,
      recordedPath: skill.path,
    });
    const baseline =
      report.copies.items.find((item) => item.role === "recorded") ??
      report.copies.items.find((item) => item.role === "canonical");
    for (const copy of report.copies.items) {
      if (copy.role !== "agent" || copy.status === "missing") continue;
      const comparison = compareCopy(copy, baseline);
      if (comparison === "hub-link") continue; // standard Hub projection is not a separate copy
      nativeCopies.push({
        name: skill.name,
        agentId: copy.id,
        path: copy.path,
        status: copy.status,
        comparison,
        issue: copy.issue ?? null,
      });
    }
  }

  const lint = await lintSkills(skills);
  const lintErrors = lint.items.flatMap((item) => {
    const findings = item.findings.filter((finding) => finding.severity === "error");
    return findings.length || item.issue ? [{ ...item, findings }] : [];
  });
  return {
    days,
    since: new Date(now.getTime() - days * 86400000).toISOString(),
    inspectedSkills: skills.length,
    usage: {
      status: usageReason ? "unknown" : "known",
      reason: usageReason,
      recordedSince: usage?.recordedSince ?? null,
    },
    neverRead: lowReads(0),
    rarelyRead: lowReads(1),
    nativeCopies,
    nativeIssues,
    lintErrors,
  };
}
