import { skillStale } from "@skill-hub/router";
import { printJson, printLines } from "../output.js";

export async function runStale(options: { days?: number; configPath?: string; json: boolean }) {
  const report = await skillStale(options);
  if (options.json) printJson(report);
  else
    printLines([
      "stale: 最近 " + report.days + " 天；检查 " + report.inspectedSkills + " 个未归档 Skill",
      "从未首读: " + (report.neverRead.items?.length ?? "unknown"),
      ...(report.neverRead.items ?? []).map(({ name }) => "  " + name),
      "首读 ≤1: " + (report.rarelyRead.items?.length ?? "unknown"),
      ...(report.rarelyRead.items ?? []).map(
        ({ name, initialBodyReads }) => "  " + name + " (" + initialBodyReads + ")",
      ),
      ...(report.usage.reason ? ["usage: " + report.usage.reason] : []),
      "原生副本: " + report.nativeCopies.length,
      ...report.nativeCopies.map(
        (copy) => "  " + copy.name + " [" + copy.agentId + "] " + copy.comparison,
      ),
      ...report.nativeIssues.map(
        (issue) => "  " + issue.name + " [" + issue.agentId + "] " + issue.code,
      ),
      "lint error: " + report.lintErrors.length,
      ...report.lintErrors.map(
        (item) =>
          "  " +
          item.name +
          " " +
          [...item.findings.map(({ code }) => code), ...(item.issue ? [item.issue.code] : [])].join(
            ", ",
          ),
      ),
    ]);
  return 0;
}
