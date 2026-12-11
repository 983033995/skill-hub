import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  catalogToSkillMetas,
  findLintSkillDirectories,
  lintSkills,
  loadHubConfig,
  readCatalog,
  resolveHubConfigPaths,
} from "@skill-hub/core";
import { getDefaultHubHome, hubLayout } from "@skill-hub/shared";
import { printJson, printLines } from "../output.js";

export async function runLint(options: {
  name?: string;
  failOn?: "warning" | "error";
  configPath?: string;
  json: boolean;
}) {
  const layout = hubLayout(getDefaultHubHome());
  const config = resolveHubConfigPaths(await loadHubConfig(options.configPath));
  const missing = (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  };
  const exists = await lstat(layout.catalog).catch(missing);
  const skills = exists
    ? catalogToSkillMetas(await readCatalog(layout.catalog), { includeArchived: true })
    : [];
  // Include raw canonical manifests which could not enter the catalog (e.g. no description).
  const canonical = await lstat(config.canonical_dir).catch(missing);
  const discovered = canonical ? await findLintSkillDirectories(config.canonical_dir) : [];
  const registered = new Set(skills.map((s) => s.name));
  const registeredPaths = new Set(skills.map((s) => path.resolve(s.path)));
  const report = await lintSkills(
    [
      ...skills,
      ...discovered.filter(
        (entry) => !registered.has(entry.name) && !registeredPaths.has(path.resolve(entry.path)),
      ),
    ],
    { name: options.name },
  );
  if (options.json) printJson(report);
  else
    printLines([
      ...report.items.flatMap((item) => [
        ...item.findings.map(
          (finding) =>
            item.name +
            " " +
            finding.code +
            " [" +
            finding.severity +
            "] " +
            finding.message +
            (finding.target ? ": " + finding.target : "") +
            (finding.relatedName ? ": " + finding.relatedName : ""),
        ),
        ...(item.issue ? [item.name + " " + item.issue.code + " " + item.issue.message] : []),
      ]),
      "lint: " +
        report.items.length +
        " Skills; " +
        report.summary.error +
        " errors, " +
        report.summary.warning +
        " warnings, " +
        report.summary.info +
        " info",
    ]);
  if (
    options.failOn &&
    (report.summary.error || (options.failOn === "warning" && report.summary.warning))
  )
    return 2;
  return report.complete ? 0 : 3;
}
