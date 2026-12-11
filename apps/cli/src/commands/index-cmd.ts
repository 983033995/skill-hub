import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  appendHistory,
  loadHubConfig,
  resolveHubConfigPaths,
  isArchivedSkill,
  scanSkills,
  skillMetaToCatalogEntry,
  updateCatalog,
} from "@skill-hub/core";
import { writeActiveBm25Index } from "@skill-hub/router";
import {
  SkillHubError,
  getDefaultHubHome,
  hubLayout,
  resolveAbsolutePath,
  isPathInside,
} from "@skill-hub/shared";
import { printJson, printLines } from "../output.js";

export async function runIndex(options: {
  json: boolean;
  rebuild: boolean;
  catalogPath?: string;
  indexDir?: string;
  configPath?: string;
  quiet?: boolean;
}): Promise<number> {
  const layout = hubLayout(getDefaultHubHome());
  const config = resolveHubConfigPaths(await loadHubConfig(options.configPath));
  const catalogPath = options.catalogPath
    ? resolveAbsolutePath(options.catalogPath)
    : layout.catalog;
  const indexDir = options.indexDir ? resolveAbsolutePath(options.indexDir) : config.index_dir;

  let meta!: Awaited<ReturnType<typeof writeActiveBm25Index>>;
  await updateCatalog(
    catalogPath,
    async (current, exists) => {
      if (!exists && !options.rebuild) {
        throw new SkillHubError({
          code: "E_INDEX",
          message: `catalog 不存在，请先 ingest 或 index --rebuild 从 canonical 扫描: ${catalogPath}`,
          details: { path: catalogPath },
        });
      }
      if (!options.rebuild && Object.keys(current.skills).length) return current;

      const physicalCanonical = await realpath(config.canonical_dir);
      const issues: Array<{ path: string; message: string }> = [];
      const refreshedSkills = await scanSkills(config.canonical_dir, {
        onIssue: (issue) => issues.push(issue),
        source: config.canonical_dir,
        provenance: {
          scope: "user",
          sourceType: "local",
          sourceRef: config.canonical_dir,
        },
      });
      if (issues.length) {
        throw new SkillHubError({
          code: "E_INDEX",
          message: `canonical 扫描不完整: ${JSON.stringify(issues)}`,
        });
      }
      return {
        version: 1,
        updatedAt: new Date().toISOString(),
        skills: Object.fromEntries([
          ...Object.entries(current.skills).filter(
            ([, entry]) =>
              isArchivedSkill(entry) ||
              (!isPathInside(entry.path, config.canonical_dir) &&
                !isPathInside(entry.path, physicalCanonical)),
          ),
          ...refreshedSkills.map((skill) => {
            const entry = skillMetaToCatalogEntry(skill);
            const previous = current.skills[skill.name];
            if (previous?.provenance) entry.provenance = { ...previous.provenance };
            if (previous?.source) entry.source = previous.source;
            return [skill.name, entry];
          }),
        ]),
      };
    },
    async (catalog) => {
      meta = await writeActiveBm25Index(indexDir, catalog);
      await appendHistory(layout.history, {
        at: meta.builtAt,
        type: "index",
        action: options.rebuild ? "rebuild" : "build",
        detail: {
          engine: meta.engine,
          skillCount: meta.skillCount,
          catalogHash: meta.catalogHash,
          artifact: path.join(indexDir, meta.artifact),
        },
      });
    },
  );
  const artifactPath = path.join(indexDir, meta.artifact);

  const result = {
    ok: true,
    ...meta,
    catalogPath,
    indexDir,
  };

  if (options.quiet) return 0;
  if (options.json) printJson(result);
  else {
    printLines([
      `index built  engine=bm25  skills=${meta.skillCount}`,
      `  catalog: ${catalogPath}`,
      `  meta:    ${path.join(indexDir, "index-meta.json")}`,
      `  artifact: ${artifactPath}`,
    ]);
  }
  return 0;
}
