import { stat } from "node:fs/promises";
import {
  agentSkillSources,
  loadHubConfig,
  readCatalog,
  scanSkills,
  sourceMappingToProvenance,
} from "@skill-hub/core";
import {
  getDefaultHubHome,
  hubLayout,
  resolveAbsolutePath,
  type SkillScope,
} from "@skill-hub/shared";
import { loadTaxonomy, OTHER_TAG, tagSkill } from "../taxonomy.js";
import { loadHubSkills } from "./load.js";

/** 全库标签汇总：驱动 Web/CLI 的分类侧栏。派生数据，不写回 catalog。 */
export async function skillTagSummary(options?: {
  catalogPath?: string;
  taxonomyPath?: string;
}): Promise<{
  total: number;
  untagged: number;
  tags: Array<{ id: string; label: string; count: number }>;
}> {
  const { skills } = await loadHubSkills({ catalogPath: options?.catalogPath });
  const taxonomy = await loadTaxonomy({ path: options?.taxonomyPath });
  const counts = new Map<string, { id: string; label: string; count: number }>();
  let untagged = 0;
  for (const skill of skills) {
    const tags = tagSkill(skill, taxonomy);
    if (tags.every((t) => t.id === OTHER_TAG.id)) untagged += 1;
    for (const t of tags) {
      const entry = counts.get(t.id) ?? { id: t.id, label: t.label, count: 0 };
      entry.count += 1;
      counts.set(t.id, entry);
    }
  }
  const tags = [...counts.values()].sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1));
  return { total: skills.length, untagged, tags };
}

export async function skillStats(options?: { catalogPath?: string }): Promise<{
  catalogPath: string;
  skillsDir: string;
  skillCount: number;
  catalogUpdatedAt: string | null;
  catalogMtime: string | null;
  indexDir: string;
  engineDefault: string;
  topKDefault: number;
  sampleNames: string[];
}> {
  const layout = hubLayout(getDefaultHubHome());
  const catalogPath = options?.catalogPath
    ? resolveAbsolutePath(options.catalogPath)
    : layout.catalog;
  const config = await loadHubConfig();

  let skillCount = 0;
  let catalogUpdatedAt: string | null = null;
  let catalogMtime: string | null = null;
  let sampleNames: string[] = [];

  try {
    const catalog = await readCatalog(catalogPath);
    skillCount = Object.keys(catalog.skills).length;
    catalogUpdatedAt = catalog.updatedAt;
    sampleNames = Object.keys(catalog.skills).sort().slice(0, 12);
    try {
      const st = await stat(catalogPath);
      catalogMtime = st.mtime.toISOString();
    } catch {
      /* ignore */
    }
  } catch {
    try {
      const skills = await scanSkills(layout.skills);
      skillCount = skills.length;
      sampleNames = skills.map((s) => s.name).slice(0, 12);
    } catch {
      skillCount = 0;
    }
  }

  return {
    catalogPath,
    skillsDir: layout.skills,
    skillCount,
    catalogUpdatedAt,
    catalogMtime,
    indexDir: layout.index,
    engineDefault: config.router.engine,
    topKDefault: config.router.top_k,
    sampleNames,
  };
}

export async function skillInventorySummary(options?: {
  agent?: string;
  scope?: SkillScope | SkillScope[];
  configPath?: string;
}): Promise<{
  agents: Array<{ id: string; path: string; exists: boolean; count: number }>;
  sources: Array<{
    id: string;
    path: string;
    scope: SkillScope;
    exists: boolean;
    count: number;
  }>;
  unionApprox: number;
  filterAgent: string | null;
  filterScope: SkillScope[] | null;
}> {
  const config = await loadHubConfig(options?.configPath);
  const { existsSync } = await import("node:fs");
  const agentsOut: Array<{ id: string; path: string; exists: boolean; count: number }> = [];
  const sourcesOut: Array<{
    id: string;
    path: string;
    scope: SkillScope;
    exists: boolean;
    count: number;
  }> = [];

  const want = options?.agent?.trim();
  const scopeValues = options?.scope
    ? Array.isArray(options.scope)
      ? options.scope
      : [options.scope]
    : null;
  const scopeSet = scopeValues ? new Set(scopeValues) : null;
  const list = config.agents.filter(
    (a) => a.enabled && (!want || a.id === want) && (!scopeSet || scopeSet.has("user")),
  );

  const allNames = new Set<string>();
  for (const a of list) {
    const p = resolveAbsolutePath(a.skills_dir);
    const exists = existsSync(p);
    let count = 0;
    if (exists) {
      try {
        const skills = await scanSkills(p);
        count = skills.length;
        for (const s of skills) allNames.add(s.name);
      } catch {
        count = 0;
      }
    }
    agentsOut.push({ id: a.id, path: p, exists, count });
  }

  for (const source of agentSkillSources(config)) {
    if (
      !source.enabled ||
      (want && source.id !== want) ||
      (scopeSet && !scopeSet.has(source.scope))
    )
      continue;
    const p = resolveAbsolutePath(source.path);
    const exists = existsSync(p);
    let count = 0;
    if (exists) {
      try {
        const skills = await scanSkills(p, {
          provenance: sourceMappingToProvenance(source, p),
        });
        count = skills.length;
        for (const s of skills) allNames.add(s.name);
      } catch {
        count = 0;
      }
    }
    sourcesOut.push({
      id: source.id,
      path: p,
      scope: source.scope,
      exists,
      count,
    });
  }

  return {
    agents: agentsOut,
    sources: sourcesOut,
    unionApprox: allNames.size,
    filterAgent: want || null,
    filterScope: scopeValues,
  };
}
