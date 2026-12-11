import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { SkillHubError } from "@skill-hub/shared";
import { parseSkillMd } from "../parse.js";
import { scanSkills } from "../scan.js";
import { hashSkillTree } from "../tree.js";
import type { SkillMeta } from "../types.js";
import {
  assertInside,
  assertSafeSkillName,
  configError,
  conflictError,
  isErrno,
  pathError,
  pathFromSubpath,
  relativeSubpath,
  rootForRead,
} from "./helpers.js";
import { parseSourceInput, validateGitRef } from "./source-input.js";
import type { GitCheckout, ManagedSourceLock, SourceSkill } from "./types.js";

const execFileAsync = promisify(execFile);

export async function findSkillFile(skillDir: string): Promise<string> {
  for (const filename of ["SKILL.md", "skill.md"]) {
    const candidate = path.join(skillDir, filename);
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
  throw new SkillHubError({
    code: "E_NOT_FOUND",
    message: `来源目录缺少 SKILL.md: ${skillDir}`,
    details: { path: skillDir },
  });
}

async function parseSourceSkill(
  skillPath: string,
  sourceLock: Omit<ManagedSourceLock, "subpath" | "treeHash"> & { subpath: string },
): Promise<SourceSkill> {
  const allowedRoot = sourceLock.type === "local" ? sourceLock.path : undefined;
  if (allowedRoot)
    assertInside(await realpath(allowedRoot), await realpath(skillPath), "来源 skill");
  const treeHash = await hashSkillTree(skillPath);
  const skillFile = await findSkillFile(skillPath);
  const meta = await parseSkillMd(skillFile, {
    source: sourceLock.url ?? sourceLock.path,
    fallbackName: path.basename(skillPath),
  });
  return {
    name: assertSafeSkillName(meta.name),
    skillPath,
    meta,
    lock: { ...sourceLock, treeHash },
  };
}

function selectNames<T extends { name: string }>(
  candidates: T[],
  requested: string[] | undefined,
  sourceLabel: string,
): T[] {
  const byName = new Map<string, T>();
  for (const candidate of candidates) {
    const name = assertSafeSkillName(candidate.name);
    if (byName.has(name)) {
      throw conflictError("来源包含同名 skill，不能静默选择", {
        name,
        source: sourceLabel,
      });
    }
    byName.set(name, candidate);
  }
  const selectedNames = requested ?? [...byName.keys()].sort((a, b) => a.localeCompare(b));
  const selected: T[] = [];
  for (const name of selectedNames) {
    const candidate = byName.get(name);
    if (!candidate) {
      throw new SkillHubError({
        code: "E_NOT_FOUND",
        message: `来源未扫描到指定 skill: ${name}`,
        details: { name, source: sourceLabel },
      });
    }
    selected.push(candidate);
  }
  if (selected.length === 0) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: `来源未扫描到任何 skill: ${sourceLabel}`,
      details: { source: sourceLabel },
    });
  }
  return selected;
}

async function scanSourceRoot(
  root: string,
  sourceBase: Omit<ManagedSourceLock, "subpath" | "treeHash">,
  requested: string[] | undefined,
  lockRoot = root,
): Promise<SourceSkill[]> {
  const issues: Array<{ path: string; message: string }> = [];
  const scanned = await scanSkills(root, {
    maxDepth: 10,
    onIssue: (issue) => issues.push(issue),
  });
  if (issues.length > 0) {
    throw pathError("来源扫描不完整，拒绝安装部分 skill", {
      source: sourceBase.url ?? sourceBase.path,
      issues,
    });
  }
  const selected = selectNames(scanned, requested, sourceBase.url ?? sourceBase.path ?? root);
  const resolved: SourceSkill[] = [];
  for (const candidate of selected) {
    const subpath = relativeSubpath(lockRoot, candidate.path);
    const skillPath = pathFromSubpath(lockRoot, subpath);
    assertInside(await realpath(root), await realpath(skillPath), "来源 skill");
    const source = await parseSourceSkill(skillPath, { ...sourceBase, subpath });
    if (source.name !== candidate.name) {
      throw conflictError("来源扫描结果在读取时发生变化", {
        expected: candidate.name,
        actual: source.name,
        path: skillPath,
      });
    }
    resolved.push(source);
  }
  return resolved.sort((a, b) => a.name.localeCompare(b.name));
}

async function runGit(args: string[], cwd?: string): Promise<string> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  });
  try {
    const result = await execFileAsync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=never", ...args],
      {
        cwd,
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
        env,
      },
    );
    return result.stdout.trim();
  } catch (error) {
    throw new SkillHubError({
      code: "E_PATH",
      message: "GitHub 来源获取失败",
      details: { command: "git", args },
      cause: error,
    });
  }
}

export async function checkoutGithub(
  url: string,
  requestedRef: string | undefined,
): Promise<GitCheckout> {
  const ref = validateGitRef(requestedRef ?? "HEAD");
  const root = await mkdtemp(path.join(tmpdir(), "skill-hub-git-"));
  const cleanup = async () => {
    await rm(root, { recursive: true, force: true });
  };
  try {
    await runGit(["clone", "--no-checkout", "--no-tags", "--depth=1", url, root]);
    if (ref === "HEAD") {
      await runGit(["-C", root, "checkout", "--detach", "HEAD"]);
    } else {
      await runGit(["-C", root, "fetch", "--no-tags", "--depth=1", "origin", ref]);
      await runGit(["-C", root, "checkout", "--detach", "FETCH_HEAD"]);
    }
    const commit = await runGit(["-C", root, "rev-parse", "--verify", "HEAD^{commit}"]);
    if (!/^[0-9a-f]{40,64}$/i.test(commit)) {
      throw configError("Git 未返回有效 commit", { url, commit });
    }
    return { root, url, ref, commit, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function attachOverlayOf(skills: SourceSkill[], overlayOf: string | undefined): void {
  if (overlayOf === undefined) return;
  if (skills.length !== 1) {
    throw configError("--overlay-of 一次只接受一个 Skill；请使用 --skill 精确选择", {
      count: skills.length,
    });
  }
  const skill = skills[0]!;
  if (skill.name === overlayOf) {
    throw configError("overlayOf 不能指向 Skill 自身", { name: skill.name });
  }
  skill.lock = { ...skill.lock, overlayOf };
}

export async function sourcesForInstall(
  source: string,
  ref: string | undefined,
  requested: string[] | undefined,
  overlayOf?: string,
): Promise<{ skills: SourceSkill[]; cleanup: () => Promise<void> }> {
  if (overlayOf !== undefined) {
    if (!overlayOf.trim() || assertSafeSkillName(overlayOf) !== overlayOf) {
      throw configError("overlayOf 必须是规范化的 Skill 名称", { overlayOf });
    }
  }
  const parsed = parseSourceInput(source);
  if (parsed.type === "local") {
    if (ref !== undefined) throw configError("本地来源不能使用 Git ref");
    const sourceRoot = await rootForRead(parsed.path!, "source");
    if (!sourceRoot.exists) throw pathError("本地来源不存在", { path: sourceRoot.path });
    const skills = await scanSourceRoot(
      sourceRoot.path,
      { type: "local", path: sourceRoot.path },
      requested,
    );
    attachOverlayOf(skills, overlayOf);
    return {
      skills,
      cleanup: async () => undefined,
    };
  }
  const checkout = await checkoutGithub(parsed.url!, ref);
  try {
    let scanRoot = checkout.root;
    if (parsed.subpath !== undefined) {
      scanRoot = pathFromSubpath(checkout.root, parsed.subpath);
      const checkoutRealPath = await realpath(checkout.root);
      const target = await rootForRead(scanRoot, "GitHub 子路径");
      if (!target.exists) throw pathError("GitHub 子路径不存在", { subpath: parsed.subpath });
      assertInside(checkoutRealPath, target.path, "GitHub 子路径");
      if (target.path !== pathFromSubpath(checkoutRealPath, parsed.subpath)) {
        throw pathError("GitHub 子路径不能经过 symlink", { subpath: parsed.subpath });
      }
    }
    const skills = await scanSourceRoot(
      scanRoot,
      {
        type: "github",
        url: checkout.url,
        ref: checkout.ref,
        commit: checkout.commit,
      },
      requested,
      checkout.root,
    );
    attachOverlayOf(skills, overlayOf);
    return {
      skills,
      cleanup: checkout.cleanup,
    };
  } catch (error) {
    await checkout.cleanup();
    throw error;
  }
}

export function sourceLabel(source: ManagedSourceLock): string {
  const base = source.url ?? source.path ?? "unknown";
  return source.subpath === "." ? base : `${base}/${source.subpath}`;
}

export function provenanceFor(source: ManagedSourceLock): SkillMeta["provenance"] {
  return {
    scope: "user",
    sourceType: source.type === "github" ? "git" : "local",
    sourceRef: source.url ?? source.path,
    revision: source.commit,
    status: "active",
    overlayOf: source.overlayOf,
  };
}

export function canonicalMeta(
  meta: SkillMeta,
  destination: string,
  source: ManagedSourceLock,
): SkillMeta {
  return {
    ...meta,
    path: destination,
    source: sourceLabel(source),
    provenance: provenanceFor(source),
  };
}

export async function sourceForLockedSkill(
  name: string,
  lock: ManagedSourceLock,
  resolveCheckout: typeof checkoutGithub = checkoutGithub,
): Promise<{ source: SourceSkill; cleanup: () => Promise<void> }> {
  if (lock.type === "local") {
    const sourceRoot = await rootForRead(lock.path!, "managed lock path");
    if (!sourceRoot.exists) {
      throw pathError("managed lock 的本地来源不存在", { name, path: sourceRoot.path });
    }
    const skillPath = pathFromSubpath(sourceRoot.path, lock.subpath);
    const source = await parseSourceSkill(skillPath, {
      type: "local",
      path: sourceRoot.path,
      subpath: lock.subpath,
      overlayOf: lock.overlayOf,
    });
    if (source.name !== name) {
      throw conflictError("managed lock 来源 skill 名称已变化", {
        expected: name,
        actual: source.name,
        path: skillPath,
      });
    }
    return { source, cleanup: async () => undefined };
  }
  const checkout = await resolveCheckout(lock.url!, lock.ref);
  try {
    const skillPath = pathFromSubpath(checkout.root, lock.subpath);
    assertInside(await realpath(checkout.root), await realpath(skillPath), "Git 来源 skill");
    const source = await parseSourceSkill(skillPath, {
      type: "github",
      url: checkout.url,
      ref: checkout.ref,
      commit: checkout.commit,
      subpath: lock.subpath,
      overlayOf: lock.overlayOf,
    });
    if (source.name !== name) {
      throw conflictError("managed lock Git 来源 skill 名称已变化", {
        expected: name,
        actual: source.name,
        path: lock.subpath,
      });
    }
    return { source, cleanup: checkout.cleanup };
  } catch (error) {
    await checkout.cleanup();
    throw error;
  }
}
