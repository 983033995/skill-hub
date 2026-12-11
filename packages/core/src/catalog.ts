import {
  readFile,
  writeFile,
  mkdir,
  rename,
  rm,
  open,
  lstat,
  realpath,
  unlink,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { SkillHubError, resolveAbsolutePath } from "@skill-hub/shared";
import { appendHistoryBatch } from "./history.js";
import type { Catalog, CatalogSkillEntry, SkillMeta, SkillStatus } from "./types.js";

export function createEmptyCatalog(now: Date = new Date()): Catalog {
  return {
    version: 1,
    updatedAt: now.toISOString(),
    skills: {},
  };
}

/**
 * 对 catalog 的 Skill 内容计算稳定 hash。
 *
 * 不包含 updatedAt，且按 Skill 名排序，避免仅因为 JSON 键顺序或写入时间
 * 变化就误判索引过期。
 */
export function catalogHash(catalog: Catalog): string {
  const normalized = Object.fromEntries(
    Object.keys(catalog.skills)
      .sort()
      .map((name) => [name, stableValue(catalog.skills[name])]),
  );
  const hash = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
  return `sha256:${hash}`;
}

export function skillMetaToCatalogEntry(meta: SkillMeta): CatalogSkillEntry {
  const entry: CatalogSkillEntry = {
    name: meta.name,
    description: meta.description,
    path: meta.path,
    hash: meta.hash,
    mtimeMs: meta.mtimeMs,
  };
  if (meta.keywords) entry.keywords = meta.keywords;
  if (meta.source) entry.source = meta.source;
  if (meta.provenance) entry.provenance = { ...meta.provenance };
  return entry;
}

export function catalogToSkillMetas(
  catalog: Catalog,
  options: { includeArchived?: boolean } = {},
): SkillMeta[] {
  return Object.values(catalog.skills)
    .filter((entry) => options.includeArchived || !isArchivedSkill(entry))
    .map((e): SkillMeta => ({
      name: e.name,
      description: e.description,
      path: e.path,
      hash: e.hash,
      mtimeMs: e.mtimeMs ?? 0,
      keywords: e.keywords,
      source: e.source,
      provenance: e.provenance ? { ...e.provenance } : undefined,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 用一组 SkillMeta 覆盖构建 catalog。 */
export function buildCatalog(skills: SkillMeta[], now: Date = new Date()): Catalog {
  const catalog = createEmptyCatalog(now);
  for (const s of skills) {
    catalog.skills[s.name] = skillMetaToCatalogEntry(s);
  }
  return catalog;
}

/**
 * 合并进现有 catalog。
 * - 默认同名直接覆盖（用于 canonical 唯一真源）
 * - `skipOnConflict`：若 hash 不同则跳过并返回 skipped 名
 */
export function upsertSkills(
  catalog: Catalog,
  skills: SkillMeta[],
  options: { skipOnHashConflict?: boolean; now?: Date } = {},
): { catalog: Catalog; skipped: string[]; updated: string[] } {
  const next: Catalog = {
    version: 1,
    updatedAt: (options.now ?? new Date()).toISOString(),
    skills: { ...catalog.skills },
  };
  const skipped: string[] = [];
  const updated: string[] = [];

  for (const s of skills) {
    const existing = next.skills[s.name];
    if (options.skipOnHashConflict && existing && existing.hash !== s.hash) {
      skipped.push(s.name);
      continue;
    }
    next.skills[s.name] = skillMetaToCatalogEntry(s);
    if (isArchivedSkill(existing)) {
      const entry = next.skills[s.name]!;
      entry.provenance = { ...entry.provenance, status: "archived" };
    }
    updated.push(s.name);
  }

  return { catalog: next, skipped, updated };
}

export function isArchivedSkill(entry: Pick<CatalogSkillEntry, "provenance"> | undefined): boolean {
  return entry?.provenance?.status === "archived";
}

export interface CatalogArchiveOptions {
  catalogPath: string;
  historyPath: string;
  names: string[];
  dryRun?: boolean;
  planToken?: string;
}

export function archiveCatalogSkills(options: CatalogArchiveOptions) {
  return changeArchiveStatus("archive", options);
}

export function unarchiveCatalogSkills(options: CatalogArchiveOptions) {
  return changeArchiveStatus("unarchive", options);
}

async function changeArchiveStatus(
  action: "archive" | "unarchive",
  options: CatalogArchiveOptions,
) {
  const abs = resolveAbsolutePath(options.catalogPath);
  const historyPath = resolveAbsolutePath(options.historyPath);
  const names = [...new Set(options.names)].sort();
  const dryRun = options.dryRun !== false;
  if (!names.length || names.some((name) => !name || name.trim() !== name)) {
    throw new SkillHubError({ code: "E_CONFIG", message: "需要一个或多个精确的 Skill 名称" });
  }
  if (historyPath === abs || historyPath === `${abs}.lock`) {
    throw new SkillHubError({ code: "E_CONFIG", message: "catalog 与 history 必须是不同文件" });
  }
  if (!dryRun && !options.planToken) {
    throw new SkillHubError({ code: "E_CONFIG", message: "写入需要预览返回的 planToken" });
  }
  const run = async () => {
    const current = await readCatalog(abs);
    const planToken = `sha256:${createHash("sha256")
      .update(
        JSON.stringify([action, abs, historyPath, names, current.updatedAt, catalogHash(current)]),
      )
      .digest("hex")}`;
    if (!dryRun && options.planToken !== planToken) {
      throw new SkillHubError({ code: "E_CONFLICT", message: "归档计划已变化，请重新预览" });
    }
    const items = names.map((name) => {
      if (!Object.hasOwn(current.skills, name)) {
        throw new SkillHubError({ code: "E_NOT_FOUND", message: `Skill 不在 catalog 中: ${name}` });
      }
      const before = current.skills[name]!.provenance?.status ?? "active";
      const after: SkillStatus =
        action === "archive" ? "archived" : before === "archived" ? "active" : before;
      return { name, before, after };
    });
    const changes = items.filter(({ before, after }) => before !== after);
    if (!dryRun && changes.length) {
      // Keep old plans invalid even if two archive transitions happen in the same millisecond.
      const at = new Date(
        Math.max(Date.now(), (Date.parse(current.updatedAt) || 0) + 1),
      ).toISOString();
      const next = { ...current, updatedAt: at, skills: { ...current.skills } };
      const events = changes.map(({ name, before, after }) => {
        const entry = next.skills[name]!;
        const provenance = { ...entry.provenance, status: after };
        next.skills[name] = { ...entry, provenance };
        return {
          at,
          type: "archive" as const,
          action,
          name,
          hash: entry.hash,
          provenance,
          detail: { before, after },
        };
      });
      // Reject link aliases before appending JSONL. A renamed catalog and its history are distinct.
      const history = await lstat(historyPath).catch((error) => {
        if (isErrno(error, "ENOENT")) return undefined;
        throw error;
      });
      if (history && (!history.isFile() || history.nlink !== 1)) {
        throw new SkillHubError({ code: "E_PATH", message: "history 必须是独立的普通文件" });
      }
      if (history) {
        const actualHistory = await realpath(historyPath);
        if (
          actualHistory === (await realpath(abs)) ||
          actualHistory === (await realpath(`${abs}.lock`))
        ) {
          throw new SkillHubError({
            code: "E_CONFIG",
            message: "catalog 与 history 必须是不同文件",
          });
        }
      }
      await writeCatalogFile(abs, next);
      try {
        await appendHistoryBatch(historyPath, events);
      } catch (cause) {
        await writeCatalogFile(abs, current);
        throw new SkillHubError({
          code: "E_PATH",
          message: "无法写入归档 history，catalog 已恢复",
          cause,
        });
      }
    }
    return { action, dryRun, planToken, items, changed: changes.length };
  };
  return dryRun ? run() : withCatalogLock(abs, run);
}

export function parseCatalogJson(raw: string, filePath: string): Catalog {
  const abs = resolveAbsolutePath(filePath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (err) {
    throw new SkillHubError({
      code: "E_PARSE",
      message: `catalog JSON 无效: ${abs}`,
      details: { path: abs },
      cause: err,
    });
  }

  return validateCatalog(parsed, abs);
}

export async function readCatalog(filePath: string): Promise<Catalog> {
  const abs = resolveAbsolutePath(filePath);
  let raw: string;
  try {
    raw = await readFile(abs, "utf8");
  } catch (err) {
    throw new SkillHubError({
      code: "E_PATH",
      message: `无法读取 catalog: ${abs}`,
      details: { path: abs },
      cause: err,
    });
  }

  return parseCatalogJson(raw, abs);
}

export async function writeCatalog(filePath: string, catalog: Catalog): Promise<void> {
  const abs = resolveAbsolutePath(filePath);
  await withCatalogLock(abs, async () => {
    let existed = true;
    try {
      await lstat(abs);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
      existed = false;
    }
    await writeCatalogFile(abs, catalog, existed);
  });
}

/**
 * Serialize read-modify-write using the latest on-disk catalog. afterCommit runs
 * under the same lock, including when the catalog was unchanged. It cannot roll
 * back a catalog that has already been written.
 */
export async function updateCatalog(
  filePath: string,
  update: (current: Catalog, exists: boolean) => Catalog | Promise<Catalog>,
  afterCommit?: (catalog: Catalog) => Promise<void>,
): Promise<{ previousCatalog: Catalog; catalog: Catalog; existed: boolean }> {
  const abs = resolveAbsolutePath(filePath);
  return withCatalogLock(abs, async () => {
    let existed = true;
    try {
      await lstat(abs);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
      existed = false;
    }
    const current = existed ? await readCatalog(abs) : createEmptyCatalog();
    const catalog = await update(current, existed);
    if (catalog !== current) await writeCatalogFile(abs, catalog, existed);
    await afterCommit?.(catalog);
    return { previousCatalog: current, catalog, existed };
  });
}

async function withCatalogLock<T>(filePath: string, work: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (isErrno(error, "EEXIST")) {
      throw new SkillHubError({
        code: "E_CONFLICT",
        message: `另一个 catalog 写入正在运行: ${filePath}`,
        details: { path: filePath, lockPath },
      });
    }
    throw error;
  }
  try {
    return await work();
  } finally {
    await handle.close();
    await unlink(lockPath);
  }
}

async function writeCatalogFile(
  abs: string,
  catalog: Catalog,
  preserveExistingMode = true,
): Promise<void> {
  const body = `${JSON.stringify(catalog, null, 2)}\n`;
  const temporary = `${abs}.${randomUUID()}.tmp`;
  let mode = 0o600;
  if (preserveExistingMode) {
    try {
      mode = (await lstat(abs)).mode & 0o777;
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
  try {
    await writeFile(temporary, body, { encoding: "utf8", mode, flag: "wx" });
    await rename(temporary, abs);
  } finally {
    await rm(temporary, { force: true });
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function validateCatalog(value: unknown, source: string): Catalog {
  if (!value || typeof value !== "object") {
    throw new SkillHubError({
      code: "E_PARSE",
      message: "catalog 根必须是对象",
      details: { path: source },
    });
  }
  const obj = value as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new SkillHubError({
      code: "E_PARSE",
      message: `不支持的 catalog.version: ${String(obj.version)}`,
      details: { path: source },
    });
  }
  if (typeof obj.updatedAt !== "string") {
    throw new SkillHubError({
      code: "E_PARSE",
      message: "catalog.updatedAt 必须是字符串",
      details: { path: source },
    });
  }
  if (!obj.skills || typeof obj.skills !== "object" || Array.isArray(obj.skills)) {
    throw new SkillHubError({
      code: "E_PARSE",
      message: "catalog.skills 必须是对象",
      details: { path: source },
    });
  }
  const validScopes = new Set(["user", "workspace", "project"]);
  const validSourceTypes = new Set(["local", "git", "registry", "generated"]);
  const validStatuses = new Set(["active", "draft", "deprecated", "archived"]);
  const seenNames = new Set<string>();
  for (const [key, rawEntry] of Object.entries(obj.skills as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw new SkillHubError({
        code: "E_PARSE",
        message: `catalog.skills 条目无效: ${key}`,
        details: { path: source, key },
      });
    }
    const entry = rawEntry as Record<string, unknown>;
    const provenance =
      entry.provenance !== undefined &&
      entry.provenance !== null &&
      typeof entry.provenance === "object" &&
      !Array.isArray(entry.provenance)
        ? (entry.provenance as Record<string, unknown>)
        : null;
    const provenanceInvalid =
      entry.provenance !== undefined &&
      (!provenance ||
        (provenance.scope !== undefined &&
          (typeof provenance.scope !== "string" || !validScopes.has(provenance.scope))) ||
        (provenance.sourceType !== undefined &&
          (typeof provenance.sourceType !== "string" ||
            !validSourceTypes.has(provenance.sourceType))) ||
        (provenance.status !== undefined &&
          (typeof provenance.status !== "string" || !validStatuses.has(provenance.status))) ||
        (provenance.sourceRef !== undefined && typeof provenance.sourceRef !== "string") ||
        (provenance.revision !== undefined && typeof provenance.revision !== "string") ||
        (provenance.overlayOf !== undefined && typeof provenance.overlayOf !== "string"));
    if (
      typeof entry.name !== "string" ||
      !entry.name.trim() ||
      entry.name !== key ||
      seenNames.has(entry.name) ||
      typeof entry.description !== "string" ||
      typeof entry.path !== "string" ||
      !entry.path.trim() ||
      typeof entry.hash !== "string" ||
      (entry.mtimeMs !== undefined &&
        (typeof entry.mtimeMs !== "number" || !Number.isFinite(entry.mtimeMs))) ||
      (entry.keywords !== undefined &&
        (!Array.isArray(entry.keywords) || entry.keywords.some((k) => typeof k !== "string"))) ||
      (entry.source !== undefined && typeof entry.source !== "string") ||
      provenanceInvalid
    ) {
      throw new SkillHubError({
        code: "E_PARSE",
        message: `catalog.skills 条目无效: ${key}`,
        details: { path: source, key },
      });
    }
    seenNames.add(entry.name);
  }

  return {
    version: 1,
    updatedAt: obj.updatedAt,
    skills: obj.skills as Catalog["skills"],
  };
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stableValue(item));
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, stableValue(record[key])]),
  );
}
