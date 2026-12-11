import { configError, pathError, resolveManagedPath } from "./helpers.js";
import type { ManagedSourceType } from "./types.js";

interface ParsedSourceInput {
  type: ManagedSourceType;
  path?: string;
  url?: string;
  subpath?: string;
}

export function validateGitRef(ref: string): string {
  if (typeof ref !== "string" || !ref.trim()) {
    throw configError("Git ref 不能为空");
  }
  const value = ref.trim();
  if (
    value.startsWith("-") ||
    /[\s~^:?*[\\]/.test(value) ||
    value.includes("..") ||
    value.includes("@{") ||
    value.endsWith(".") ||
    value.endsWith("/")
  ) {
    throw configError("Git ref 不安全或无效", { ref });
  }
  return value;
}

export function normalizeGithubUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "github.com" ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw pathError("Git 来源只允许无凭据的 GitHub HTTPS URL", { source: "<invalid GitHub URL>" });
  }
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length !== 2) {
    throw pathError("GitHub URL 必须是 owner/repo", { source: "<invalid GitHub URL>" });
  }
  const [owner, repoWithSuffix] = parts;
  const repo = repoWithSuffix?.endsWith(".git") ? repoWithSuffix.slice(0, -4) : repoWithSuffix;
  if (!isGithubPart(owner) || !isGithubPart(repo)) {
    throw pathError("GitHub owner/repo 无效", { source: "<invalid GitHub URL>" });
  }
  return `https://github.com/${owner}/${repo}.git`;
}

function isGithubPart(value: string | undefined): value is string {
  return Boolean(
    value && value !== "." && value !== ".." && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value),
  );
}

function normalizeGithubShorthand(raw: string): string | null {
  const parts = raw.split("/");
  if (parts.length !== 2 || !isGithubPart(parts[0]) || !isGithubPart(parts[1])) return null;
  return `https://github.com/${parts[0]}/${parts[1]}.git`;
}

export function assertGithubSubpath(subpath: string): void {
  if (
    /[\p{Cc}\\]/u.test(subpath) ||
    subpath.split("/").some((part) => !part || [".", "..", ".git"].includes(part.toLowerCase()))
  ) {
    throw pathError("GitHub 子路径必须由安全的非空路径段组成");
  }
}

export function parseSourceInput(raw: string): ParsedSourceInput {
  if (typeof raw !== "string" || !raw.trim()) {
    throw configError("install/adopt 需要 source");
  }
  const source = raw.trim();
  if (source.startsWith("github:")) {
    if (/\p{Cc}/u.test(raw)) throw pathError("GitHub 来源不能包含控制字符");
    const [owner, repo, ...segments] = raw.trimStart().slice("github:".length).split("/");
    const url = normalizeGithubShorthand(`${owner}/${repo ?? ""}`);
    if (!url) throw pathError("GitHub 来源必须使用 github:owner/repo[/subpath]");
    if (segments.length === 0) return { type: "github", url };
    const subpath = segments.join("/");
    assertGithubSubpath(subpath);
    return { type: "github", url, subpath };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
    const url = normalizeGithubUrl(source);
    if (!url) throw pathError("Git 来源 URL 无效", { source });
    return { type: "github", url };
  }
  const shorthand = normalizeGithubShorthand(source);
  if (shorthand) return { type: "github", url: shorthand };
  if (/^(git@|ssh:|github\.com\/)/i.test(source)) {
    throw pathError("Git 来源只允许 GitHub HTTPS 或 owner/repo", { source });
  }
  return { type: "local", path: resolveManagedPath(source, "source") };
}
