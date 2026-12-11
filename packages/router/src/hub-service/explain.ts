import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  catalogToSkillMetas,
  detectConflicts,
  effectiveSkillScope,
  historyForSkill,
  loadHubConfig,
  readCatalog,
  readHistory,
  resolveHubConfigPaths,
  scanSkills,
  selectPreferredSkill,
  sha256Content,
  sourceMappingToProvenance,
  type Catalog,
  type Conflict,
  type SkillHistoryEntry,
  type SkillMeta,
} from "@skill-hub/core";
import {
  SkillHubError,
  getDefaultHubHome,
  hubLayout,
  resolveAbsolutePath,
  type HubConfig,
  type SkillScope,
} from "@skill-hub/shared";
import { suggestSkillNames } from "../suggest.js";

export interface SkillPathRecord {
  agentId: string;
  enabled: boolean;
  target: string;
  exists: boolean;
  mode: "missing" | "symlink" | "copy" | "real";
  status: "missing" | "ok" | "wrong_target" | "broken_symlink" | "content_mismatch" | "real_path";
  actual?: string;
  detail?: string;
}

export interface SkillPathResult {
  name: string;
  recordedPath: string;
  canonicalPath: string;
  canonicalExists: boolean;
  source: {
    path: string | null;
    ref: string | null;
    type: string | null;
  };
  agents: SkillPathRecord[];
}

export interface SkillExplainResult {
  name: string;
  catalogPath: string;
  meta: SkillMeta;
  scope: SkillScope;
  source: string | null;
  revision: string | null;
  status: string | null;
  variants: SkillMeta[];
  winner: SkillMeta | null;
  winnerReason: string | null;
  conflict: Conflict | null;
  overlay: {
    overlayOf: string | null;
    base: Pick<SkillMeta, "name" | "path" | "hash" | "provenance"> | null;
  };
  paths: SkillPathResult;
  history: SkillHistoryEntry[];
}

interface InsightContext {
  config: HubConfig;
  catalogPath: string;
  catalog: Catalog | null;
  meta: SkillMeta;
  variants: SkillMeta[];
}

export async function skillPaths(options: {
  name: string;
  catalogPath?: string;
  configPath?: string;
}): Promise<SkillPathResult> {
  const context = await loadInsightContext(options);
  const { meta, config } = context;
  const canonicalPath = path.join(config.canonical_dir, meta.name);
  const canonicalExists = await pathExists(canonicalPath);
  const agents = await Promise.all(
    config.agents.map(async (agent) => {
      const target = path.join(agent.skills_dir, meta.name);
      return {
        agentId: agent.id,
        enabled: agent.enabled,
        target,
        ...(await inspectProjection(target, meta.path, meta.hash)),
      };
    }),
  );

  return {
    name: meta.name,
    recordedPath: meta.path,
    canonicalPath,
    canonicalExists,
    source: {
      path: meta.provenance?.sourceRef ?? meta.source ?? null,
      ref: meta.provenance?.sourceRef ?? meta.source ?? null,
      type: meta.provenance?.sourceType ?? null,
    },
    agents,
  };
}

export async function skillExplain(options: {
  name: string;
  catalogPath?: string;
  configPath?: string;
  historyPath?: string;
}): Promise<SkillExplainResult> {
  const context = await loadInsightContext(options);
  const { meta, variants } = context;
  const conflict = detectConflicts(variants).find((item) => item.name === meta.name) ?? null;
  const winner = selectPreferredSkill(variants) ?? null;
  const overlayOf = meta.provenance?.overlayOf ?? null;
  let base: SkillMeta | null = null;
  if (overlayOf) {
    base = variants.find((item) => item.name === overlayOf) ?? null;
    const baseEntry = context.catalog?.skills[overlayOf];
    if (!base && baseEntry && context.catalog) {
      base =
        catalogToSkillMetas({
          version: 1,
          updatedAt: context.catalog.updatedAt,
          skills: { [overlayOf]: baseEntry },
        })[0] ?? null;
    }
  }
  const historyPath = options.historyPath
    ? resolveAbsolutePath(options.historyPath)
    : hubLayout(getDefaultHubHome()).history;

  return {
    name: meta.name,
    catalogPath: context.catalogPath,
    meta,
    scope: effectiveSkillScope(meta),
    source: meta.provenance?.sourceRef ?? meta.source ?? null,
    revision: meta.provenance?.revision ?? null,
    status: meta.provenance?.status ?? null,
    variants,
    winner,
    winnerReason: conflict?.winnerReason ?? null,
    conflict,
    overlay: { overlayOf, base: base ? pickSkillIdentity(base) : null },
    paths: await skillPaths(options),
    history: await historyForSkill(historyPath, meta.name),
  };
}

export async function skillHistory(options: {
  name?: string;
  historyPath?: string;
  limit?: number;
}): Promise<{
  path: string;
  name: string | null;
  entries: SkillHistoryEntry[];
}> {
  const historyPath = options.historyPath
    ? resolveAbsolutePath(options.historyPath)
    : hubLayout(getDefaultHubHome()).history;
  const name = options.name?.trim() || null;
  const all = await readHistory(historyPath);
  const filtered = name ? all.filter((entry) => entry.name === name) : all;
  const limit = Math.max(1, Math.floor(options.limit ?? 50));
  return {
    path: historyPath,
    name,
    entries: filtered.slice().reverse().slice(0, limit),
  };
}

async function loadInsightContext(options: {
  name: string;
  catalogPath?: string;
  configPath?: string;
}): Promise<InsightContext> {
  const name = options.name.trim();
  if (!name) throw new SkillHubError({ code: "E_CONFIG", message: "命令需要 name" });

  const config = resolveHubConfigPaths(await loadHubConfig(options.configPath));
  const catalogPath = options.catalogPath
    ? resolveAbsolutePath(options.catalogPath)
    : hubLayout(getDefaultHubHome()).catalog;
  let catalog: Catalog | null = null;
  let catalogSkills: SkillMeta[] = [];
  try {
    catalog = await readCatalog(catalogPath);
    catalogSkills = catalogToSkillMetas(catalog);
  } catch {
    catalogSkills = await scanSkills(config.canonical_dir, {
      provenance: { scope: "user", sourceType: "local", sourceRef: config.canonical_dir },
    });
  }

  const catalogMeta = catalogSkills.find((item) => item.name === name);
  if (!catalogMeta) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: `skill 不存在: ${name}`,
      details: { name, catalogPath, suggestions: suggestSkillNames(name, catalogSkills) },
    });
  }

  const variants: SkillMeta[] = [catalogMeta];
  for (const agent of config.agents.filter((item) => item.enabled)) {
    const agentPath = resolveAbsolutePath(agent.skills_dir);
    try {
      const found = await scanSkills(agentPath, {
        agentId: agent.id,
        source: agentPath,
        provenance: { scope: "user", sourceType: "local", sourceRef: agentPath },
        maxDepth: 5,
      });
      variants.push(...found.filter((item) => item.name === name));
    } catch {
      // explain/path 是只读诊断；缺失的 Agent 目录由 path 结果显示 missing。
    }
  }
  for (const source of (config.sources ?? []).filter((item) => item.enabled)) {
    const sourcePath = resolveAbsolutePath(source.path);
    try {
      const found = await scanSkills(sourcePath, {
        source: sourcePath,
        provenance: sourceMappingToProvenance(source, sourcePath),
        maxDepth: 5,
      });
      variants.push(...found.filter((item) => item.name === name));
    } catch {
      // 未挂载的 workspace/project source 不应阻断对 catalog Skill 的解释。
    }
  }

  const unique = new Map<string, SkillMeta>();
  for (const variant of variants) {
    const key = [
      variant.path,
      variant.hash,
      variant.provenance?.sourceRef ?? "",
      variant.agentsPresent?.join(",") ?? "",
    ].join("|");
    unique.set(key, variant);
  }
  return { config, catalogPath, catalog, meta: catalogMeta, variants: [...unique.values()] };
}

async function inspectProjection(
  target: string,
  expected: string,
  expectedHash: string,
): Promise<Omit<SkillPathRecord, "agentId" | "enabled" | "target">> {
  let st;
  try {
    st = await lstat(target);
  } catch {
    return { exists: false, mode: "missing", status: "missing", detail: "目标不存在" };
  }
  if (st.isSymbolicLink()) {
    try {
      const actual = await realpath(target);
      const want = await safeRealpath(expected);
      return actual === want
        ? { exists: true, mode: "symlink", status: "ok", actual }
        : {
            exists: true,
            mode: "symlink",
            status: "wrong_target",
            actual,
            detail: `当前指向 ${actual}`,
          };
    } catch {
      return {
        exists: true,
        mode: "symlink",
        status: "broken_symlink",
        detail: "死链",
      };
    }
  }
  if (st.isDirectory()) {
    const actualHash = await readSkillHash(target);
    if (actualHash === expectedHash) {
      return { exists: true, mode: "copy", status: "ok", detail: "实体副本内容匹配" };
    }
    return {
      exists: true,
      mode: "copy",
      status: "content_mismatch",
      detail: "实体副本 SKILL.md hash 不匹配",
    };
  }
  return { exists: true, mode: "real", status: "real_path", detail: "目标是实体文件" };
}

async function readSkillHash(dir: string): Promise<string | null> {
  for (const fileName of ["SKILL.md", "skill.md"]) {
    try {
      return sha256Content(await readFile(path.join(dir, fileName), "utf8"));
    } catch {
      // try alternate casing
    }
  }
  return null;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function safeRealpath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function pickSkillIdentity(
  skill: SkillMeta,
): Pick<SkillMeta, "name" | "path" | "hash" | "provenance"> {
  return {
    name: skill.name,
    path: skill.path,
    hash: skill.hash,
    provenance: skill.provenance,
  };
}
