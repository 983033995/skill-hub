import { loadHubConfig, readCatalog, type Catalog } from "@skill-hub/core";
import {
  SkillHubError,
  getDefaultHubHome,
  hubLayout,
  resolveAbsolutePath,
  type SkillScope,
} from "@skill-hub/shared";
import { routeWithProfile, type RouteWithProfileResult } from "../factory.js";
import { inspectBm25Index } from "../index-store.js";
import { loadLocalKeywords } from "../local-keywords.js";
import { loadTaxonomy, tagSkill, type SkillTag } from "../taxonomy.js";
import { observeSearch } from "../usage.js";
import { loadHubSkills } from "./load.js";

export function skillSearch(options: Parameters<typeof searchSkills>[0]) {
  return observeSearch(() => searchSkills(options), options.query);
}

async function searchSkills(options: {
  query: string;
  topK?: number;
  profile?: string;
  scope?: SkillScope | SkillScope[];
  engine?: string;
  tag?: string;
  catalogPath?: string;
  configPath?: string;
  indexDir?: string;
  profilesDir?: string;
  taxonomyPath?: string;
  includeArchived?: boolean;
}): Promise<
  Omit<RouteWithProfileResult, "results"> & {
    results: Array<RouteWithProfileResult["results"][number] & { tags: SkillTag[] }>;
    query: string;
    top_k: number;
    tag: string | null;
    indexFresh: boolean | null;
    indexRebuildRecommended: boolean;
    indexSource: "persistent" | "memory-filtered" | "memory";
    indexReason: string;
  }
> {
  if (!options.query.trim()) {
    throw new SkillHubError({
      code: "E_CONFIG",
      message: "skill_search 需要 query",
    });
  }

  const config = await loadHubConfig(options.configPath);
  const resolvedConfig = {
    ...config,
    canonical_dir: resolveAbsolutePath(config.canonical_dir),
    index_dir: resolveAbsolutePath(config.index_dir),
  };
  const catalogPath = options.catalogPath
    ? resolveAbsolutePath(options.catalogPath)
    : hubLayout(getDefaultHubHome()).catalog;
  const { skills } = await loadHubSkills({
    catalogPath,
    skillsDir: resolvedConfig.canonical_dir,
    includeArchived: options.includeArchived,
  });
  const topK = options.topK ?? config.router.top_k ?? 5;
  const engine = options.engine ?? config.router.engine;

  let catalog: Catalog | null = null;
  try {
    catalog = await readCatalog(catalogPath);
  } catch {
    catalog = null;
  }
  const inspection =
    engine === "bm25"
      ? await inspectBm25Index({
          indexDir: options.indexDir
            ? resolveAbsolutePath(options.indexDir)
            : resolvedConfig.index_dir,
          catalog,
        })
      : null;
  const hasFilteredCandidates = Boolean(
    options.includeArchived ||
    options.profile ||
    (options.scope && (Array.isArray(options.scope) ? options.scope.length : true)),
  );
  const localKeywords =
    engine === "bm25" && process.env.SKILL_HUB_BM25_KEYWORDS
      ? await loadLocalKeywords(process.env.SKILL_HUB_BM25_KEYWORDS)
      : undefined;
  const usesLocalKeywords = Boolean(
    !/^[\u4e00-\u9fff]$/.test(options.query.trim()) &&
    localKeywords?.size &&
    skills.some((s) => localKeywords.has(s.name)),
  );
  const canUsePersistent = Boolean(
    inspection?.fresh && inspection.router && !hasFilteredCandidates && !usesLocalKeywords,
  );

  const routed = await routeWithProfile({
    text: options.query,
    topK,
    profile: options.profile,
    scope: options.scope,
    profilesDir: options.profilesDir,
    engine,
    skills,
    localKeywords: usesLocalKeywords ? localKeywords : undefined,
    prebuiltEngine: canUsePersistent ? (inspection?.router ?? undefined) : undefined,
  });

  const indexFresh = inspection ? inspection.fresh : null;
  const indexSource = canUsePersistent
    ? "persistent"
    : inspection?.fresh && hasFilteredCandidates
      ? "memory-filtered"
      : "memory";
  const indexRebuildRecommended = Boolean(inspection && !inspection.fresh);

  const taxonomy = await loadTaxonomy({ path: options.taxonomyPath });
  const tagFilter = options.tag?.trim() || null;
  const tagged = routed.results.map((r) => ({ ...r, tags: tagSkill(r, taxonomy) }));
  const results = tagFilter ? tagged.filter((r) => r.tags.some((t) => t.id === tagFilter)) : tagged;

  return {
    ...routed,
    results,
    indexFresh,
    indexRebuildRecommended,
    indexSource,
    indexReason:
      (routed.localKeywordsApplied ? "已应用本地 BM25 检索词，仅在内存构建；" : "") +
      (inspection?.reason ??
        (engine === "bm25" ? "未检查持久化索引" : `engine=${engine} 不使用 bm25 artifact`)),
    query: options.query,
    top_k: topK,
    tag: tagFilter,
  };
}
