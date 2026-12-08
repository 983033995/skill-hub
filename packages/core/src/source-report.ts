import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isPathInside, normalizeSkillName, SkillHubError, type HubConfig } from "@skill-hub/shared";
import {
  inspectCanonicalSkill,
  inspectManagedLockForReport,
  rejectCanonicalGitMetadata,
  sourceForLockedSkill,
} from "./managed.js";
import { hashSkillTree } from "./tree.js";
import { asString, splitFrontmatter } from "./frontmatter.js";
import { sha256Content } from "./hash.js";

type Location = { role: "canonical" | "recorded" | "agent" | "source"; id: string; path: string };
type Copy = Location & {
  status:
    | "directory"
    | "hub_link"
    | "wrong_target"
    | "external_link"
    | "broken_link"
    | "missing"
    | "blocked";
  actual?: string;
  manifestHash?: string;
  treeHash?: string;
  issue?: string;
};

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function canonicalRoot(dir: string) {
  return realpath(dir).catch((error) => {
    if (missing(error)) return path.resolve(dir);
    throw error;
  });
}

type ManifestBigIntStats = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  ctimeNs: bigint;
  isFile(): boolean;
};

type ManifestFileHandle = {
  stat(opts: { bigint: true }): Promise<ManifestBigIntStats>;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
};

export type ManifestFsOps = {
  lstat(filePath: string, opts: { bigint: true }): Promise<ManifestBigIntStats>;
  open(filePath: string, flags: number): Promise<ManifestFileHandle>;
  realpath(filePath: string): Promise<string>;
};

const defaultManifestFsOps: ManifestFsOps = { lstat, open, realpath };

/** Read only the named descriptor from one resolved directory; never list external files. */
export async function inspectManifest(
  name: string,
  directory: string,
  requireDeclaredName: boolean,
  fsOps: ManifestFsOps = defaultManifestFsOps,
) {
  let manifest = path.join(directory, "SKILL.md");
  let info = await fsOps.lstat(manifest, { bigint: true }).catch((error) => {
    if (!missing(error)) throw error;
    return null;
  });
  if (!info) {
    manifest = path.join(directory, "skill.md");
    info = await fsOps.lstat(manifest, { bigint: true });
  }
  if (!info.isFile()) throw new Error("Skill 清单不是普通非软链文件");
  const file = await fsOps.open(
    manifest,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || info.ino !== before.ino || info.dev !== before.dev)
      throw new Error("Skill 清单已替换");
    const currentDir = await fsOps.realpath(directory).catch(() => null);
    const currentStat = await fsOps.lstat(manifest, { bigint: true }).catch(() => null);
    if (
      currentDir !== directory ||
      !currentStat ||
      !currentStat.isFile() ||
      currentStat.dev !== before.dev ||
      currentStat.ino !== before.ino
    )
      throw new Error("Skill 清单已替换");
    if (before.size > 1024n * 1024n) throw new Error("SKILL.md 超过 1 MiB 比较上限");
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (
      BigInt(length) !== before.size ||
      after.size !== before.size ||
      after.ctimeNs !== before.ctimeNs
    )
      throw new Error("读取期间 SKILL.md 发生变化");
    const bytes = buffer.subarray(0, length);
    const { data } = splitFrontmatter(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const declared = asString(data.name);
    if (
      (!declared && requireDeclaredName) ||
      normalizeSkillName(declared ?? path.basename(directory)) !== name
    )
      throw new Error("清单未声明匹配的 Skill 名称");
    if (!requireDeclaredName && !asString(data.description)?.trim())
      throw new Error("SKILL.md 缺少 description");
    return sha256Content(bytes);
  } finally {
    await file.close();
  }
}

export function validateReportName(name: string) {
  let normalized: string | undefined;
  if (/^[a-z0-9._-]+$/.test(name) && name !== "." && name !== "..") {
    try {
      normalized = normalizeSkillName(name);
    } catch {
      normalized = undefined;
    }
  }
  if (normalized !== name)
    throw new SkillHubError({
      code: "E_CONFIG",
      message: "source-report 需要一个精确的 Skill 名称",
    });
}

async function inspectCopy(
  name: string,
  location: Location,
  canonicalDir: string,
  canonical?: Copy,
): Promise<Copy> {
  try {
    const info = await lstat(location.path).catch((error) => {
      if (missing(error)) return null;
      throw error;
    });
    if (!info) return { ...location, status: "missing" };
    if (info.isSymbolicLink()) {
      const actual = await realpath(location.path).catch((error) => {
        if (missing(error)) return null;
        throw error;
      });
      if (!actual) return { ...location, status: "broken_link" };
      if (canonical?.status === "directory" && actual === canonical.actual)
        return {
          ...location,
          status: "hub_link",
          actual,
          treeHash: canonical.treeHash,
          manifestHash: canonical.manifestHash,
        };
      const root = await canonicalRoot(canonicalDir);
      if (isPathInside(actual, root)) return { ...location, status: "wrong_target", actual };
      const external = { ...location, status: "external_link" as const, actual };
      try {
        return { ...external, manifestHash: await inspectManifest(name, actual, true) };
      } catch (error) {
        return { ...external, issue: String(error) };
      }
    }
    if (!info.isDirectory()) return { ...location, status: "blocked", issue: "不是 Skill 目录" };
    // A directory occupying the name may be unrelated. Do not hash it as a skill.
    const actual = await realpath(location.path);
    const manifestOnly =
      location.role === "recorded" && !isPathInside(actual, await canonicalRoot(canonicalDir));
    const manifestHash = await inspectManifest(name, actual, manifestOnly);
    const directory = { ...location, status: "directory" as const, actual, manifestHash };
    // The catalog records a runtime path, not permission to walk an arbitrary external tree.
    if (manifestOnly) return directory;
    try {
      return { ...directory, treeHash: await hashSkillTree(actual) };
    } catch (error) {
      return { ...directory, status: "blocked", issue: String(error) };
    }
  } catch (error) {
    return { ...location, status: "blocked", issue: String(error) };
  }
}

async function inspectLock(name: string, stateDir: string, canonical: Copy) {
  const { lockPath, lockStatus, lockValid, source, issues } = await inspectManagedLockForReport(
    stateDir,
    name,
  );
  let currentTreeHash = canonical.treeHash ?? null;
  if (source && canonical.status === "blocked") {
    // The lock tracks payload, not frontmatter validity (e.g. a deleted SKILL.md).
    try {
      currentTreeHash =
        (await inspectCanonicalSkill(path.dirname(canonical.path), name))?.treeHash ?? null;
    } catch (error) {
      issues.push(String(error));
    }
  }
  let canonicalGitSafe = true;
  if (
    source &&
    (canonical.status === "directory" ||
      (canonical.status === "blocked" && Boolean(currentTreeHash)))
  ) {
    try {
      await rejectCanonicalGitMetadata(canonical.actual ?? canonical.path, name);
    } catch (error) {
      canonicalGitSafe = false;
      issues.push(String(error));
    }
  }
  const localStatus = !source
    ? lockStatus === "unknown"
      ? "unknown"
      : "unmanaged"
    : canonical.status === "missing"
      ? "missing"
      : !currentTreeHash
        ? "blocked"
        : currentTreeHash === source.treeHash
          ? "clean"
          : "modified";

  let sourceAvailability: "present" | "missing" | "unknown" = "unknown";
  let upstreamStatus: "unchanged" | "changed" | "unknown" = "unknown";
  let sourceTreeHash: string | null = null;
  if (source?.type === "local") {
    const target = path.resolve(source.path!, source.subpath);
    sourceAvailability = await stat(target).then(
      () => "present" as const,
      (error) => {
        issues.push(String(error));
        return missing(error) ? ("missing" as const) : ("unknown" as const);
      },
    );
    if (sourceAvailability === "present")
      try {
        // Use the same validated lock snapshot for the type check and the read.
        const { source: upstream } = await sourceForLockedSkill(name, source);
        sourceTreeHash = upstream.lock.treeHash;
        upstreamStatus = sourceTreeHash === source.treeHash ? "unchanged" : "changed";
      } catch (error) {
        issues.push(String(error));
      }
  }
  return {
    lockPath,
    lockStatus,
    lockValid,
    canonicalGitSafe,
    source,
    localStatus,
    currentTreeHash,
    sourceAvailability,
    upstreamStatus,
    sourceTreeHash,
    updateAvailable: upstreamStatus === "unknown" ? null : upstreamStatus === "changed",
    // Managed update only. Agent copy conflicts have a separate scope.
    applyBlocked:
      !lockValid || !canonicalGitSafe || localStatus !== "clean" || upstreamStatus === "unknown",
    issues,
  };
}

/** Inspect only configured same-name destinations and the recorded runtime path, never a full takeover. */
export async function inspectSourceReport(options: {
  name: string;
  config: HubConfig;
  stateDir: string;
  recordedPath?: string;
}) {
  const { name, config, stateDir, recordedPath } = options;
  validateReportName(name);
  const canonical = await inspectCopy(
    name,
    {
      role: "canonical",
      id: "hub",
      path: path.join(config.canonical_dir, name),
    },
    config.canonical_dir,
  );
  const locations: Location[] = [
    ...(recordedPath && path.resolve(recordedPath) !== path.resolve(canonical.path)
      ? [{ role: "recorded" as const, id: "catalog", path: recordedPath }]
      : []),
    ...config.agents
      .filter((a) => a.enabled)
      .map((a) => ({
        role: "agent" as const,
        id: a.id,
        path: path.join(a.skills_dir, name),
      })),
    ...(config.sources ?? [])
      .filter((s) => s.enabled)
      .map((s) => ({
        role: "source" as const,
        id: s.id,
        path: path.join(s.path, name),
      })),
  ];
  const items = [canonical];
  for (const location of locations)
    items.push(await inspectCopy(name, location, config.canonical_dir, canonical));
  const hashes = new Set(items.flatMap((item) => (item.treeHash ? [item.treeHash] : [])));
  const manifests = new Set(
    items.flatMap((item) => (item.manifestHash ? [item.manifestHash] : [])),
  );
  const conflictBasis = manifests.size > 1 ? "SKILL.md" : hashes.size > 1 ? "tree" : null;
  const inspectedTrees = new Set(items.filter((i) => i.treeHash).map((i) => i.actual));
  const incomplete = items.some(
    (i) =>
      i.status !== "missing" &&
      !i.treeHash &&
      !(i.role === "recorded" && i.status === "directory" && inspectedTrees.has(i.actual)),
  );
  const copies = {
    scope:
      "recorded path and direct same-name paths in canonical/enabled agents/configured sources",
    // A proven difference remains a conflict even when a third location cannot be compared.
    conflict: conflictBasis ? true : incomplete || !hashes.size ? null : false,
    conflictBasis,
    items,
  };
  return { copies, managed: await inspectLock(name, stateDir, canonical) };
}
