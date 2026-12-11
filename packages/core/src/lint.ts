import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isPathInside, SkillHubError } from "@skill-hub/shared";
import { estimateContext } from "./context-cost.js";
import { splitFrontmatter } from "./frontmatter.js";
import { sha256Content } from "./hash.js";
import type { SkillMeta } from "./types.js";

type SkillLocation = Pick<SkillMeta, "name" | "path">;
type Severity = "error" | "warning" | "info";

export interface SkillLintFinding {
  code: "L001" | "L002" | "L003" | "L004" | "L005" | "L006" | "L007" | "L008";
  severity: Severity;
  message: string;
  line?: number;
  target?: string;
  relatedName?: string;
  similarity?: number;
}

interface LintItem extends SkillLocation {
  findings: SkillLintFinding[];
  issue?: { code: string; message: string };
}

const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 512;
const MAX_TREE_BYTES = 16 * 1024 * 1024;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Read a manifest beneath the resolved Skill, without executing text or following out-of-root links. */
export async function readLocalSkillManifest(dir: string) {
  try {
    const root = await realpath(dir);
    const candidate = path.join(root, "SKILL.md");
    const file = await realpath(
      (await lstat(candidate).catch((error) => {
        if (!isMissing(error)) throw error;
        return null;
      }))
        ? candidate
        : path.join(root, "skill.md"),
    );
    if (!isPathInside(file, root) || path.relative(root, file).split(path.sep).includes(".git")) {
      throw new Error("SKILL.md 链接越出可读目录");
    }
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) {
        throw new Error("SKILL.md 必须是 10MiB 内的普通文件");
      }
      const bytes = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const chunk = await handle.read(bytes, length, bytes.length - length, null);
        if (!chunk.bytesRead) break;
        length += chunk.bytesRead;
      }
      const [after, current] = await Promise.all([handle.stat(), stat(file)]);
      if (
        length !== info.size ||
        after.size !== info.size ||
        after.mtimeMs !== info.mtimeMs ||
        current.dev !== info.dev ||
        current.ino !== info.ino ||
        (await realpath(file)) !== file
      ) {
        throw new Error("读取期间 SKILL.md 发生变化");
      }
      const content = bytes.subarray(0, length);
      return {
        root,
        raw: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
        hash: sha256Content(content),
      };
    } finally {
      await handle.close();
    }
  } catch (cause) {
    throw new SkillHubError({
      code: "E_PATH",
      message: "无法安全读取 SKILL.md",
      details: { path: dir },
      cause,
    });
  }
}

/** Catalogs contain only parsed manifests; lint must also support invalid, unregistered files. */
export async function findLintSkillDirectories(root: string): Promise<SkillLocation[]> {
  const skills: SkillLocation[] = [];
  const visit = async (directory: string, depth: number) => {
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some((e) => /^(?:SKILL|skill)\.md$/.test(e.name))) {
      skills.push({ name: path.basename(directory), path: directory });
      return;
    }
    if (depth >= 4) return;
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        !["node_modules", "dist", "coverage"].includes(entry.name)
      ) {
        await visit(path.join(directory, entry.name), depth + 1);
      }
    }
  };
  await visit(root, 0);
  return skills;
}

async function directoryExceedsLimits(root: string): Promise<boolean> {
  let files = 0;
  let size = 0;
  const queue = [root];
  while (queue.length) {
    const directory = queue.pop()!;
    if ((await realpath(directory)) !== directory) {
      throw new SkillHubError({ code: "E_PATH", message: "检查期间目录发生变化" });
    }
    for (const entry of await readdir(directory)) {
      const candidate = path.join(directory, entry);
      const info = await lstat(candidate);
      if (info.isDirectory()) queue.push(candidate);
      else {
        files++;
        size += info.size;
        if (files > MAX_FILES || size > MAX_TREE_BYTES) return true;
      }
    }
  }
  return false;
}

function markdownDestinations(body: string): Array<{ target: string; line: number }> {
  const found: Array<{ target: string; line: number }> = [];
  let fence: string | undefined;
  for (const [index, text] of body.split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (/^(?: {4}|\t)/.test(text)) continue; // indented code
    const line = text.replace(/(\x60+).*?\1/g, "");
    const destinationAt = (start: number, inline: boolean) => {
      const rest = line.slice(start).trimStart();
      let target: string;
      if (rest.startsWith("<")) {
        const end = rest.indexOf(">");
        if (end < 0) return;
        target = rest.slice(1, end);
      } else {
        let cursor = 0;
        let depth = 0;
        while (cursor < rest.length) {
          const char = rest[cursor]!;
          if (char === "\\" && /[()\\]/.test(rest[cursor + 1] ?? "")) cursor += 2;
          else {
            if (/\s/.test(char) || (char === ")" && depth === 0)) break;
            if (char === "(") depth++;
            if (char === ")") depth--;
            cursor++;
          }
        }
        if (depth !== 0) return;
        target = rest.slice(0, cursor).replace(/\\([()\\])/g, "$1");
      }
      if (target && (!inline || rest.includes(")"))) found.push({ target, line: index + 1 });
    };
    const definition = /^ {0,3}\[[^\]]+\]:/.exec(line);
    if (definition) {
      destinationAt(definition[0].length, false);
      continue;
    }
    let labels = 0;
    for (let cursor = 0; cursor < line.length; cursor++) {
      const char = line[cursor];
      if (char === "\\") {
        cursor++;
      } else if (char === "[") {
        labels++;
      } else if (char === "]" && labels) {
        labels--;
        if (line[cursor + 1] === "(") destinationAt(cursor + 2, true);
      }
    }
  }
  return found;
}

async function linkIssue(root: string, target: string): Promise<string | undefined> {
  if (/^(?:[a-z][a-z0-9+.-]*:|[/#?])/i.test(target)) return;
  let relative: string;
  try {
    relative = decodeURIComponent(target.split(/[?#]/, 1)[0]!).replaceAll("\\", "/");
  } catch {
    return "链接路径的 URL 编码无效";
  }
  const resolved = path.resolve(root, relative);
  if (!isPathInside(resolved, root)) return "链接目标越出 Skill 目录";
  try {
    if (!isPathInside(await realpath(resolved), root)) return "链接目标越出 Skill 目录";
  } catch (error) {
    return isMissing(error) ? "链接目标不存在" : "链接目标不可访问";
  }
  return undefined;
}

function descriptionTokens(description: string): Set<string> {
  const normalized = description.normalize("NFKC").toLowerCase();
  const tokens = normalized.match(/\p{Script=Han}|[\p{L}\p{N}]+/gu) ?? [];
  // Run segmentation is necessary when Han is preceded by a non-Han word.
  return new Set(tokens.flatMap((word) => word.split(/(\p{Script=Han})/u).filter(Boolean)));
}

function similarity(a: Set<string>, b: Set<string>): number {
  const shared = [...a].filter((token) => b.has(token)).length;
  return shared ? shared / (a.size + b.size - shared) : 0;
}

function message(error: unknown) {
  const code = error instanceof SkillHubError ? error.code : "E_PATH";
  return { code, message: error instanceof Error ? error.message : String(error) };
}

export async function lintSkills(skills: SkillLocation[], options: { name?: string } = {}) {
  const selected = skills.filter(({ name }) => !options.name || options.name === name);
  const selectedSkills = new Set(selected);
  if (!selected.length && options.name) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: "Skill 不存在",
      details: { name: options.name },
    });
  }
  const declarations = new Map<string, Set<string>>();
  const items: LintItem[] = [];
  const manifest = new Map<
    string,
    {
      root: string;
      description: string;
      data: Record<string, unknown>;
      body: string;
      strictYaml?: boolean;
    }
  >();
  for (const skill of skills) {
    try {
      const { root, raw } = await readLocalSkillManifest(skill.path);
      const parsed = splitFrontmatter(raw);
      const description =
        typeof parsed.data.description === "string" ? parsed.data.description.trim() : "";
      declarations.set(skill.path, descriptionTokens(description));
      if (selectedSkills.has(skill)) manifest.set(skill.path, { root, description, ...parsed });
    } catch (error) {
      if (selectedSkills.has(skill)) items.push({ ...skill, findings: [], issue: message(error) });
    }
  }

  for (const skill of selected) {
    const parsed = manifest.get(skill.path);
    if (!parsed) continue;
    const { data, description, body, strictYaml, root } = parsed;
    const findings: SkillLintFinding[] = [];
    const item: LintItem = { ...skill, findings };
    items.push(item);
    const name = data.name;
    if (
      typeof name !== "string" ||
      name.length > 64 ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
      name !== path.basename(path.resolve(skill.path))
    ) {
      findings.push({
        code: "L001",
        severity: "error",
        message: "name 须为不超过 64 字符的小写连字符名称，且与目录名一致",
      });
    }
    if (!description || description.length > 1024) {
      findings.push({
        code: "L002",
        severity: "error",
        message: "description 须非空且不超过 1024 字符",
      });
    }
    if (description && !/\b(?:use\s+when|trigger\w*)\b|当|适用于|用于/i.test(description)) {
      findings.push({ code: "L003", severity: "warning", message: "description 缺少明确触发词" });
    }
    const lines = body ? body.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
    if (estimateContext(body).estimatedTokens > 5000 || lines > 500) {
      findings.push({
        code: "L004",
        severity: "warning",
        message: "正文超过 5000 估算 tokens 或 500 行",
      });
    }
    for (const { target, line } of markdownDestinations(body)) {
      const issue = await linkIssue(root, target);
      if (issue) findings.push({ code: "L005", severity: "warning", message: issue, target, line });
    }
    try {
      if (await directoryExceedsLimits(root)) {
        findings.push({
          code: "L006",
          severity: "warning",
          message: "目录超过 512 个文件或 16MiB",
        });
      }
    } catch (error) {
      item.issue = message(error);
    }
    const tokens = declarations.get(skill.path)!;
    for (const peer of skills) {
      const other = declarations.get(peer.path);
      if (peer.path === skill.path || !other) continue;
      const score = similarity(tokens, other);
      if (score >= 0.8) {
        findings.push({
          code: "L007",
          severity: "info",
          message: "description 与同库 Skill 高度相似",
          relatedName: peer.name,
          similarity: score,
        });
      }
    }
    if (strictYaml === false) {
      findings.push({
        code: "L008",
        severity: "warning",
        message: "frontmatter 仅在旧 description 兼容修复后可解析",
      });
    }
  }

  const summary = { error: 0, warning: 0, info: 0 };
  for (const item of items) {
    if (item.issue) summary.error++;
    for (const finding of item.findings) summary[finding.severity]++;
  }
  return {
    complete: items.every((item) => !item.issue),
    items: items.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)),
    summary,
  };
}
