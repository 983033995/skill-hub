import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { resolveAbsolutePath } from "@skill-hub/shared";
import { assertSafeSkillName, isErrno, rootForRead, safeChild } from "./managed/helpers.js";
import { MANAGED_LOCK_FILENAME, readManagedLock } from "./managed/lock-store.js";
import { assertGithubSubpath, normalizeGithubUrl, validateGitRef } from "./managed/source-input.js";

export type ExternalLockFormat = "vercel-global" | "vercel-local" | "skillshare";

export interface ExternalLockPreviewOptions {
  format: ExternalLockFormat;
  canonicalDir: string;
  stateDir: string;
  /** Project root for Vercel local or source root for Skillshare. Defaults to cwd. */
  cwd?: string;
  /** Override the format's default path; relative paths resolve against cwd. */
  lockPath?: string;
}

export type ExternalLockHash =
  | {
      kind: "contentHash" | "skillFolderHash" | "computedHash" | "tree_hash" | "archive_sha256";
      value: string;
      scope?: "skill-file";
    }
  | { kind: "file_hashes"; value: Record<string, string> };

export interface ExternalLockPreviewEntry {
  key: string;
  /** Hub-normalized name implied by the external key; null when invalid. */
  name: string | null;
  sourceType: string | null;
  source: string | null;
  ref: string | null;
  commit: string | null;
  subpath: string | null;
  externalHash: ExternalLockHash | null;
  provenance: {
    sourceUrl: string | null;
    sourceName?: string | null;
    relativePath?: string;
    kind?: string | null;
    group?: string | null;
    into?: string | null;
    tracked?: boolean;
    version?: string | null;
  };
  /** null means the local status could not be verified. */
  canonicalPresent: boolean | null;
  managedLocked: boolean | null;
  supported: boolean;
  unsupportedReason: string | null;
  suggestedCommand: string | null;
}

export interface ExternalLockPreviewIssue {
  code:
    | "missing_file"
    | "unreadable_file"
    | "invalid_json"
    | "invalid_schema"
    | "unsupported_version"
    | "invalid_entry"
    | "ambiguous_name"
    | "invalid_canonical"
    | "invalid_managed_lock";
  path: string;
  key?: string;
  message: string;
}

export interface ExternalLockPreview {
  format: ExternalLockFormat;
  lockPath: string;
  version: number | null;
  entries: ExternalLockPreviewEntry[];
  issues: ExternalLockPreviewIssue[];
  summary: {
    total: number;
    supported: number;
    unsupported: number;
    canonicalPresent: number;
    managedLocked: number;
  };
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(row: JsonObject, key: string): string | null {
  const value = row[key];
  if (value === undefined || value === "") return null;
  if (typeof value !== "string" || /\p{Cc}/u.test(value)) {
    throw new Error(`字段 ${key} 必须是不含控制字符的字符串`);
  }
  return value;
}

function lockPathFor(options: ExternalLockPreviewOptions): string {
  const cwd = resolveAbsolutePath(options.cwd ?? process.cwd());
  if (options.lockPath !== undefined) {
    return options.lockPath.startsWith("~/")
      ? resolveAbsolutePath(options.lockPath)
      : path.resolve(cwd, options.lockPath);
  }
  if (options.format === "vercel-global") {
    const xdg = process.env.XDG_STATE_HOME;
    return xdg
      ? path.resolve(cwd, xdg, "skills", ".skill-lock.json")
      : path.join(homedir(), ".agents", ".skill-lock.json");
  }
  return path.join(cwd, options.format === "vercel-local" ? "skills-lock.json" : ".metadata.json");
}

async function readExternalLockFile(lockPath: string): Promise<string> {
  const handle = await open(
    lockPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await handle.stat()).isFile()) throw new Error("not a regular file");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function externalHashFor(
  format: ExternalLockFormat,
  version: number,
  row: JsonObject,
): ExternalLockHash | null {
  if (format === "skillshare") {
    const tree = stringField(row, "tree_hash");
    if (tree !== null) return { kind: "tree_hash", value: tree };
    const archive = stringField(row, "archive_sha256");
    if (archive !== null) return { kind: "archive_sha256", value: archive };
    const fileHashes = row.file_hashes;
    if (fileHashes === undefined) return null;
    if (!isObject(fileHashes)) throw new Error("字段 file_hashes 必须是对象");
    const hashes = Object.keys(fileHashes).map((key) => {
      const hash = stringField(fileHashes, key);
      if (hash === null) throw new Error("字段 file_hashes 必须包含非空哈希");
      return [key, hash] as const;
    });
    return { kind: "file_hashes", value: Object.fromEntries(hashes) };
  }
  const kind =
    format === "vercel-local" ? "computedHash" : version === 2 ? "contentHash" : "skillFolderHash";
  const value = stringField(row, kind);
  const scope = format === "vercel-local" ? stringField(row, "computedHashScope") : null;
  if (scope !== null && scope !== "skill-file") throw new Error("computedHashScope 未知");
  return value === null ? null : { kind, value, ...(scope ? { scope } : {}) };
}

/** Never return a URL's embedded credentials, query, or fragment as provenance. */
function displaySource(source: string | null): string | null {
  if (source === null || !/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) return source;
  try {
    const url = new URL(source);
    if (!(url.username || url.password || url.search || url.hash)) return source;
    url.username = url.password = url.search = url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function parseEntry(
  entry: ExternalLockPreviewEntry,
  format: ExternalLockFormat,
  version: number,
  raw: unknown,
): string | null {
  const skillshare = format === "skillshare";
  assertGithubSubpath(entry.key);
  if (!skillshare && entry.key.includes("/")) throw new Error("Skill 锁键不能是路径");
  entry.name = assertSafeSkillName(path.posix.basename(entry.key));
  if (!isObject(raw)) throw new Error("条目必须是对象");

  const source = stringField(raw, "source");
  if (!source?.trim()) throw new Error("条目缺少 source");
  entry.source = displaySource(source);
  entry.sourceType = stringField(raw, skillshare ? "type" : "sourceType");
  if (!skillshare && !entry.sourceType?.trim()) throw new Error("条目缺少 sourceType");
  const sourceUrl = stringField(raw, skillshare ? "repo_url" : "sourceUrl");
  entry.provenance.sourceUrl = displaySource(sourceUrl);
  if (skillshare) {
    const group = stringField(raw, "group");
    if (group !== null) assertGithubSubpath(group);
    if (raw.tracked !== undefined && typeof raw.tracked !== "boolean") {
      throw new Error("字段 tracked 必须是布尔值");
    }
    Object.assign(entry.provenance, {
      relativePath: group && !entry.key.includes("/") ? `${group}/${entry.key}` : entry.key,
      kind: stringField(raw, "kind"),
      group,
      into: stringField(raw, "into"),
      tracked: raw.tracked === true,
      version: stringField(raw, "version"),
    });
  } else {
    entry.provenance.sourceName = stringField(raw, "skillName");
  }

  const ref = stringField(raw, skillshare ? "branch" : "ref");
  if (ref !== null) {
    try {
      entry.ref = validateGitRef(ref);
    } catch {
      throw new Error("条目的 Git ref 无效");
    }
  }
  const commit = stringField(raw, "commit");
  if (commit !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit)) {
    throw new Error("条目的 commit 必须是完整 Git SHA");
  }
  entry.commit = commit;
  const skillPath = stringField(raw, skillshare ? "subdir" : "skillPath");
  if (skillPath !== null) {
    // Vercel records a file path, while Skillshare records a directory.
    if (skillPath !== ".") assertGithubSubpath(skillPath);
    entry.subpath = skillshare
      ? skillPath
      : skillPath.replace(/(^|\/)skill\.md$/i, "").replace(/\/$/, "") || ".";
  }
  entry.externalHash = externalHashFor(format, version, raw);

  const type = entry.sourceType;
  if (entry.provenance.kind && entry.provenance.kind !== "skill") {
    entry.unsupportedReason = "Skillshare 条目不是 Skill";
  } else if (entry.provenance.tracked) {
    entry.unsupportedReason = "Skillshare 条目指向跟踪的仓库，未确定单个 Skill";
  } else if (
    entry.provenance.sourceName &&
    assertSafeSkillName(entry.provenance.sourceName) !== entry.name
  ) {
    entry.unsupportedReason = "外部锁使用了安装别名，Hub 不会按别名安装";
  } else if (
    type === "github" ||
    (skillshare &&
      (type === "github-subdir" || type === "git-https" || type === "git-https-subdir"))
  ) {
    const github = githubSource(source, sourceUrl, entry, skillshare);
    if (github) return github;
    entry.unsupportedReason = "没有可安全映射的 GitHub HTTPS 仓库来源";
  } else {
    entry.unsupportedReason = "来源类型无法映射到 Hub 的 GitHub 安装预览";
  }
  return null;
}

function githubRepo(input: string): string | null {
  const match = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)\/?$/i.exec(input);
  if (!match || match[0] !== input) return null;
  try {
    return normalizeGithubUrl(`https://github.com/${match[1]}`);
  } catch {
    return null;
  }
}

function githubSource(
  source: string,
  sourceUrl: string | null,
  entry: ExternalLockPreviewEntry,
  skillshare: boolean,
): string | null {
  const repo = githubRepo(skillshare ? (sourceUrl ?? source) : source);
  if (repo === null) return null;
  if (!skillshare && sourceUrl !== null) {
    const directRepo = githubRepo(sourceUrl);
    if (directRepo === null) {
      // Compare repository identity without guessing the ref/path split in a web URL.
      const web = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/(?:tree|blob)\/[^?#]+$/i.exec(sourceUrl);
      if (!web || !entry.subpath || !(entry.ref || entry.commit)) return null;
      if (githubRepo(web[1]!)?.toLowerCase() !== repo.toLowerCase()) return null;
    } else if (directRepo.toLowerCase() !== repo.toLowerCase()) {
      return null;
    }
  }
  if (!entry.subpath || entry.subpath === ".") return repo;
  const ownerRepo = repo.slice("https://github.com/".length, -".git".length);
  return `github:${ownerRepo}/${entry.subpath}`;
}

function shellArgument(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

async function canonicalHasSkill(root: string, name: string): Promise<boolean> {
  const dir = safeChild(root, name, "canonical Skill");
  try {
    if (!(await lstat(dir)).isDirectory()) throw new Error("not a direct directory");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
  for (const filename of ["SKILL.md", "skill.md"]) {
    try {
      if ((await lstat(path.join(dir, filename))).isFile()) return true;
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
  throw new Error("no regular SKILL.md");
}

/** Read-only: never resolve or read an external entry's source, and never run its suggestion. */
export async function previewExternalLock(
  options: ExternalLockPreviewOptions,
): Promise<ExternalLockPreview> {
  const { format } = options;
  const lockPath = lockPathFor(options);
  const issues: ExternalLockPreviewIssue[] = [];
  const entries: ExternalLockPreviewEntry[] = [];
  const summary = { total: 0, supported: 0, unsupported: 0, canonicalPresent: 0, managedLocked: 0 };
  const report: ExternalLockPreview = { format, lockPath, version: null, entries, issues, summary };
  let raw: string;
  try {
    raw = await readExternalLockFile(lockPath);
  } catch (error) {
    const missing = isErrno(error, "ENOENT");
    issues.push({
      code: missing ? "missing_file" : "unreadable_file",
      path: lockPath,
      message: missing ? "外部锁文件不存在" : "外部锁不可读或不是普通文件",
    });
    return report;
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    issues.push({ code: "invalid_json", path: lockPath, message: "外部锁不是有效 JSON" });
    return report;
  }
  if (!isObject(body) || typeof body.version !== "number" || !Number.isInteger(body.version)) {
    issues.push({ code: "invalid_schema", path: lockPath, message: "外部锁缺少有效的 version" });
    return report;
  }
  const version = (report.version = body.version);
  const versions = format === "vercel-global" ? [2, 3] : format === "vercel-local" ? [2] : [1];
  if (!versions.includes(version)) {
    issues.push({
      code: "unsupported_version",
      path: lockPath,
      message: `不支持外部锁版本 ${version}`,
    });
    return report;
  }
  const records = body[format === "skillshare" ? "entries" : "skills"];
  if (!isObject(records)) {
    issues.push({ code: "invalid_schema", path: lockPath, message: "外部锁缺少有效的条目映射" });
    return report;
  }

  const canonicalDir = resolveAbsolutePath(options.canonicalDir);
  const stateDir = resolveAbsolutePath(options.stateDir);
  const [canonical, managed] = await Promise.all([
    rootForRead(canonicalDir, "canonicalDir").catch(() => {
      issues.push({
        code: "invalid_canonical",
        path: canonicalDir,
        message: "无法检查 canonical 目录",
      });
      return null;
    }),
    readManagedLock(stateDir).catch(() => {
      issues.push({
        code: "invalid_managed_lock",
        path: path.join(stateDir, MANAGED_LOCK_FILENAME),
        message: "Hub 来源锁不可读或格式无效，无法确认已绑定状态",
      });
      return null;
    }),
  ]);

  const candidates = new Map<ExternalLockPreviewEntry, string>();
  const nameCounts = new Map<string, number>();
  for (const [key, row] of Object.entries(records)) {
    const entry: ExternalLockPreviewEntry = {
      key,
      name: null,
      sourceType: null,
      source: null,
      ref: null,
      commit: null,
      subpath: null,
      externalHash: null,
      provenance: { sourceUrl: null },
      canonicalPresent: null,
      managedLocked: null,
      supported: false,
      unsupportedReason: null,
      suggestedCommand: null,
    };
    entries.push(entry);
    try {
      const candidate = parseEntry(entry, format, version, row);
      if (candidate !== null) {
        entry.supported = true;
        candidates.set(entry, candidate);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "条目无效";
      entry.unsupportedReason = message;
      issues.push({ code: "invalid_entry", path: lockPath, key, message });
    }
    if (entry.name) nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }

  const canonicalByName = new Map<string, boolean | null>();
  for (const entry of entries) {
    const name = entry.name;
    if (!name) continue;
    if (!canonicalByName.has(name)) {
      canonicalByName.set(name, canonical ? false : null);
      if (canonical?.exists) {
        try {
          canonicalByName.set(name, await canonicalHasSkill(canonical.path, name));
        } catch {
          canonicalByName.set(name, null);
          issues.push({
            code: "invalid_canonical",
            path: canonical.path,
            key: entry.key,
            message: "同名 canonical 路径不可读或不是实体 Skill",
          });
        }
      }
      if (nameCounts.get(name)! > 1) {
        issues.push({
          code: "ambiguous_name",
          path: lockPath,
          key: entry.key,
          message: `多个外部条目对应同一个 Hub 名称 ${name}，请人工选择`,
        });
      }
    }
    entry.canonicalPresent = canonicalByName.get(name)!;
    entry.managedLocked = managed ? Object.hasOwn(managed.skills, name) : null;
    const candidate = candidates.get(entry);
    if (
      candidate &&
      entry.managedLocked === false &&
      entry.canonicalPresent !== null &&
      nameCounts.get(name) === 1
    ) {
      const action = entry.canonicalPresent ? "adopt" : "install";
      const pin = entry.commit ?? entry.ref;
      entry.suggestedCommand = `skill-hub ${action} ${shellArgument(candidate)} --skill ${name}${pin === null ? "" : ` --ref ${shellArgument(pin)}`} --dry-run`;
    }
  }
  summary.total = entries.length;
  summary.supported = candidates.size;
  summary.unsupported = entries.length - candidates.size;
  summary.canonicalPresent = entries.filter((entry) => entry.canonicalPresent === true).length;
  summary.managedLocked = entries.filter((entry) => entry.managedLocked === true).length;
  return report;
}
