import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
import { lstat, open, opendir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  isArchivedSkill,
  parseCatalogJson,
  readUsageReport,
  sha256Content,
  splitFrontmatter,
} from "@skill-hub/core";
import {
  SkillHubError,
  hubLayout,
  isPathInside,
  resolveAbsolutePath,
  type HubConfig,
} from "@skill-hub/shared";
import { loadProfile, skillMatchesProfile } from "./profile.js";

const MAX_FILES = 512;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_CATALOG_BYTES = 32 * 1024 * 1024;
const MAX_TREE_ENTRIES = 2048;
const LIST_PAGE_SIZE = 10;
const DIRECTORY_PAGE_SIZE = 100;
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_OPEN = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

interface Resource {
  uri: string;
  name: string;
  mimeType: string;
  description?: string;
  size?: number;
}

interface Publication {
  entry: {
    uri: string;
    frontmatter: { name: string; description: string; [key: string]: unknown };
    resources: Array<{ uri: string; digest: string; size: number }>;
  };
  directories: Map<string, Resource[]>;
  read?: { text: string; mimeType: string } | { bytes: Uint8Array; mimeType: string };
}

class UnpublishableSkill extends Error {}

export class InvalidMcpSkillsCursor extends Error {}

function validName(name: string): boolean {
  return name.length <= 64 && NAME.test(name);
}

function validSegment(segment: string): boolean {
  return (
    segment !== "" &&
    ![".", "..", ".git"].includes(segment) &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    [...segment].every((character) => character >= " " && character !== "\x7f")
  );
}

function skillUri(name: string, segments: string[] = []): string {
  return `skill://${name}${segments.map((segment) => `/${encodeURIComponent(segment)}`).join("")}`;
}

/** Check the original wire URI before URL normalisation can erase dot segments. */
export function parseMcpSkillUri(uri: string): { name: string; segments: string[] } | undefined {
  const [name, ...encoded] = uri.startsWith("skill://")
    ? uri.slice("skill://".length).split("/")
    : [];
  if (!name || !validName(name)) return;
  try {
    const segments = encoded.map((segment) => decodeURIComponent(segment));
    if (segments.every(validSegment) && skillUri(name, segments) === uri) return { name, segments };
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
  }
}

function page<T>(items: T[], size: number, scope: string, cursor?: string) {
  const token = (offset: number) => Buffer.from(`${scope}\n${offset}`).toString("base64url");
  const offset =
    cursor === undefined
      ? 0
      : Number(Buffer.from(cursor, "base64url").toString("utf8").split("\n").at(-1));
  if (
    cursor !== undefined &&
    (!Number.isSafeInteger(offset) ||
      offset < size ||
      offset % size !== 0 ||
      offset >= items.length ||
      token(offset) !== cursor)
  )
    throw new InvalidMcpSkillsCursor("Invalid or expired pagination cursor");
  const end = offset + size;
  return {
    items: items.slice(offset, end),
    ...(end < items.length ? { nextCursor: token(end) } : {}),
  };
}

function exactUtf8(bytes: Buffer): string | undefined {
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : undefined;
}

function frontmatterFor(text: string, name: string): Publication["entry"]["frontmatter"] {
  const { data, strictYaml } = splitFrontmatter(text);
  const { description, compatibility, metadata } = data;
  if (
    strictYaml !== true ||
    data.name !== name ||
    typeof description !== "string" ||
    !description.trim() ||
    [...description].length > 1024 ||
    (compatibility !== undefined &&
      (typeof compatibility !== "string" ||
        compatibility === "" ||
        [...compatibility].length > 500)) ||
    (metadata !== undefined &&
      (metadata === null ||
        typeof metadata !== "object" ||
        Array.isArray(metadata) ||
        Object.values(metadata).some((value) => typeof value !== "string")))
  )
    throw new UnpublishableSkill();
  // JSON cannot represent YAML's non-finite numbers without changing their values.
  JSON.stringify(data, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new UnpublishableSkill();
    return value;
  });
  return { ...data, name, description };
}

function mimeType(file: string, text: string | undefined): string {
  switch (path.extname(file).toLowerCase()) {
    case ".md":
      return "text/markdown";
    case ".json":
      return "application/json";
    case ".yaml":
    case ".yml":
      return "application/yaml";
    case ".pdf":
      return "application/pdf";
    case ".png":
      return "image/png";
    case ".jpeg":
    case ".jpg":
      return "image/jpeg";
    case ".svg":
      return "image/svg+xml";
    default:
      return text === undefined ? "application/octet-stream" : "text/plain";
  }
}

function unchanged(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

async function checkPath(file: string, root: string): Promise<void> {
  if (!isPathInside(file, root) || (await realpath(file)) !== file) throw new UnpublishableSkill();
}

async function readStableFile(
  file: string,
  root: string,
  info: BigIntStats,
  remaining: number,
): Promise<Buffer> {
  if (info.size > BigInt(remaining)) throw new UnpublishableSkill();
  await checkPath(file, root);
  const handle = await open(file, SAFE_OPEN);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || !unchanged(info, before)) throw new UnpublishableSkill();
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== Number(before.size) || !unchanged(before, await handle.stat({ bigint: true })))
      throw new UnpublishableSkill();
    await checkPath(file, root);
    if (!unchanged(before, await lstat(file, { bigint: true }))) throw new UnpublishableSkill();
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

async function inspectSkill(
  canonical: string,
  name: string,
  requestedUri?: string,
): Promise<Publication | undefined> {
  const root = path.join(canonical, name);
  const uri = skillUri(name, ["SKILL.md"]);
  const resources: Publication["entry"]["resources"] = [];
  const directories: Publication["directories"] = new Map();
  let frontmatter: Publication["entry"]["frontmatter"] | undefined;
  let read: Publication["read"];
  let entries = 0;
  let totalBytes = 0;
  try {
    async function walk(segments: string[], info: BigIntStats): Promise<Resource> {
      const file = path.join(root, ...segments);
      const address = skillUri(name, segments);
      const label = segments.at(-1) ?? name;
      if (info.isDirectory()) {
        await checkPath(file, canonical);
        const children: Resource[] = [];
        const names: string[] = [];
        const dir = await opendir(file);
        for await (const child of dir) {
          if (++entries > MAX_TREE_ENTRIES) throw new UnpublishableSkill();
          // As in core tree hashing, repository metadata is not a Skill resource.
          if (child.name === ".git") continue;
          if (!validSegment(child.name)) throw new UnpublishableSkill();
          names.push(child.name);
        }
        // The iterator closes the directory before descent, including on very deep trees.
        for (const child of names) {
          children.push(
            await walk([...segments, child], await lstat(path.join(file, child), { bigint: true })),
          );
        }
        await checkPath(file, canonical);
        if (!unchanged(info, await lstat(file, { bigint: true }))) throw new UnpublishableSkill();
        directories.set(address, children.sort(byUri));
        return { uri: address, name: label, mimeType: "inode/directory" };
      }
      if (!info.isFile() || resources.length >= MAX_FILES) throw new UnpublishableSkill();
      // Segments came from within this Skill, and exact realpath equality rejects all link redirects.
      const bytes = await readStableFile(file, canonical, info, MAX_BYTES - totalBytes);
      totalBytes += bytes.length;
      resources.push({ uri: address, digest: sha256Content(bytes), size: bytes.length });
      const text = exactUtf8(bytes);
      const mime = mimeType(label, text);
      if (address === requestedUri)
        read = text === undefined ? { bytes, mimeType: mime } : { text, mimeType: mime };
      if (address === uri) {
        if (text === undefined) throw new UnpublishableSkill();
        frontmatter = frontmatterFor(text, name);
        return {
          uri: address,
          name,
          description: frontmatter.description,
          mimeType: mime,
          size: bytes.length,
        };
      }
      return { uri: address, name: label, mimeType: mime, size: bytes.length };
    }
    const info = await lstat(root, { bigint: true });
    if (!info.isDirectory()) return;
    await walk([], info);
    if (frontmatter)
      return { entry: { uri, frontmatter, resources: resources.sort(byUri) }, directories, read };
  } catch (error) {
    // Per-Skill failures never publish a partial manifest or block its siblings.
    if (
      error instanceof UnpublishableSkill ||
      error instanceof URIError ||
      (error instanceof SkillHubError && error.code === "E_PARSE") ||
      ["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return;
    throw error;
  }
}

function byUri(a: { uri: string }, b: { uri: string }): number {
  return a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function archivedNames(catalogPath: string): Promise<Set<string>> {
  let root: string;
  let file: string;
  let info: BigIntStats;
  try {
    root = await realpath(path.dirname(catalogPath));
    file = path.join(root, path.basename(catalogPath));
    info = await lstat(file, { bigint: true });
  } catch (error) {
    if (missing(error)) return new Set();
    throw error;
  }
  if (!info.isFile())
    throw new SkillHubError({ code: "E_PATH", message: "catalog 必须为普通文件" });
  const bytes = await readStableFile(file, root, info, MAX_CATALOG_BYTES);
  const catalog = parseCatalogJson(bytes.toString("utf8"), file);
  return new Set(
    Object.values(catalog.skills)
      .filter(isArchivedSkill)
      .map((entry) => entry.name),
  );
}

async function usageNames(file: string): Promise<string[]> {
  const report = await readUsageReport({ file, days: 30 });
  const totals = new Map<string, { reads: number; appearances: number }>();
  for (const row of report.skills) {
    const total = totals.get(row.name) ?? { reads: 0, appearances: 0 };
    total.reads += row.initialBodyReads;
    total.appearances += row.appearances;
    totals.set(row.name, total);
  }
  return [...totals]
    .sort(
      ([a, x], [b, y]) => y.reads - x.reads || y.appearances - x.appearances || a.localeCompare(b),
    )
    .map(([name]) => name);
}

async function optionalProfile() {
  try {
    return await loadProfile("mcp-skills");
  } catch (error) {
    // The shared loader reports E_CONFIG only when none of its search locations has a usable profile.
    if (error instanceof SkillHubError && error.code === "E_CONFIG") return undefined;
    throw error;
  }
}

/** Filesystem-backed publication, independent of the legacy paged/observed reader. */
export function createMcpSkillSource(config: HubConfig) {
  const layout = hubLayout();
  const rawCanonical = resolveAbsolutePath(config.canonical_dir);
  const maxList = config.mcp_skills?.max_list ?? 20;

  async function canonicalRoot() {
    try {
      return await realpath(rawCanonical);
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  async function resolve(uri: string, content = false) {
    const target = parseMcpSkillUri(uri);
    if (!target) return;
    const canonical = await canonicalRoot();
    if (!canonical || (await archivedNames(layout.catalog)).has(target.name)) return;
    return inspectSkill(canonical, target.name, content ? uri : undefined);
  }

  async function curated() {
    const canonical = await canonicalRoot();
    if (!canonical || config.mcp_skills?.include?.length === 0) return [];
    const archived = await archivedNames(layout.catalog);
    const include = config.mcp_skills?.include;
    const profile = include === undefined ? await optionalProfile() : undefined;
    const candidates =
      include ??
      (profile
        ? (await readdir(canonical)).sort()
        : await usageNames(
            process.env.SKILL_HUB_USAGE_LOG || path.join(layout.home, "usage.jsonl"),
          ));
    const limit = include || profile ? maxList : Math.min(20, maxList);
    const selected: Publication[] = [];
    for (const name of new Set(candidates)) {
      if (!validName(name) || archived.has(name)) continue;
      const publication = await inspectSkill(canonical, name);
      if (!publication) continue;
      const fm = publication.entry.frontmatter;
      const keywords = Array.isArray(fm.keywords)
        ? fm.keywords.filter((value): value is string => typeof value === "string")
        : undefined;
      if (
        profile &&
        !skillMatchesProfile({ ...fm, keywords, path: "", hash: "", mtimeMs: 0 }, profile)
      )
        continue;
      selected.push(publication);
      if (selected.length >= limit) break;
    }
    return selected;
  }

  return {
    async list({ cursor }: { cursor?: string }) {
      const { items, nextCursor } = page(await curated(), LIST_PAGE_SIZE, "skills/list", cursor);
      return { skills: items.map(({ entry }) => entry), ...(nextCursor ? { nextCursor } : {}) };
    },
    async listResources() {
      return (await curated()).map(({ entry, directories }) =>
        directories.get(skillUri(entry.frontmatter.name))!.find(({ uri }) => uri === entry.uri)!,
      );
    },
    async get(uri: string) {
      const publication = await resolve(uri);
      return publication?.entry.uri === uri ? publication.entry : undefined;
    },
    async read(uri: string) {
      return (await resolve(uri, true))?.read;
    },
    async readDirectory(uri: string, { cursor }: { cursor?: string }) {
      const children = (await resolve(uri))?.directories.get(uri);
      if (!children) return;
      const { items, nextCursor } = page(children, DIRECTORY_PAGE_SIZE, uri, cursor);
      return { resources: items, ...(nextCursor ? { nextCursor } : {}) };
    },
  };
}
