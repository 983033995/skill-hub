import { cp, lstat, readdir, readFile, readlink, realpath, rename, stat } from "node:fs/promises";
import path from "node:path";
import { hashSkillTree } from "../tree.js";
import {
  assertSafeSkillName,
  conflictError,
  isErrno,
  isInside,
  pathError,
  pathExists,
  safeChild,
} from "./helpers.js";
import type { ExistingSkill } from "./types.js";

export async function rejectCanonicalGitMetadata(
  skillPath: string,
  name: string,
  allowRoot = true,
): Promise<void> {
  const root = await realpath(skillPath);
  async function visit(directory: string, ancestors: Set<string>): Promise<void> {
    const resolved = await realpath(directory);
    if (!isInside(root, resolved)) {
      throw pathError("canonical Skill 内部链接越界", { name, path: directory });
    }
    if (ancestors.has(resolved)) {
      throw pathError("canonical Skill 内部链接环路", { name, path: directory });
    }
    const nextAncestors = new Set(ancestors).add(resolved);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.name === ".git") {
        if (directory === root && allowRoot) {
          const info = await lstat(target);
          const reference = info.isSymbolicLink()
            ? await readlink(target)
            : info.isFile()
              ? (await readFile(target, "utf8")).match(/^gitdir:\s*(.+)/)?.[1]?.trim()
              : undefined;
          if (reference) {
            const absolute = path.resolve(root, reference);
            let resolved = absolute;
            try {
              resolved = await realpath(absolute);
            } catch (error) {
              if (!isErrno(error, "ENOENT")) throw error;
            }
            if (isInside(root, absolute) || isInside(root, resolved)) {
              throw conflictError("根 .git 引用 Skill 内容目录，拒绝替换其目标", { name });
            }
          }
          continue;
        }
        throw conflictError("Skill 包含不受管的嵌套或备份 .git 元数据，拒绝替换", {
          name,
          path: target,
        });
      }
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      let info;
      try {
        info = await stat(target);
      } catch (error) {
        if (isErrno(error, "ENOENT")) {
          throw conflictError("canonical Skill 在检查期间发生变化", { name, path: target });
        }
        throw error;
      }
      if (info.isDirectory()) await visit(target, nextAncestors);
    }
  }
  await visit(root, new Set());
}

export async function inspectCanonicalSkill(
  canonicalRoot: string,
  name: string,
): Promise<ExistingSkill | undefined> {
  const destination = safeChild(canonicalRoot, assertSafeSkillName(name), "canonical skill");
  let info;
  try {
    info = await lstat(destination);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw pathError("canonical Skill 不能是 symlink", { name, path: destination });
  }
  if (!info.isDirectory()) {
    throw pathError("canonical Skill 不是目录", { name, path: destination });
  }
  return { path: destination, treeHash: await hashSkillTree(destination) };
}

export async function copySkillTree(source: string, destination: string): Promise<void> {
  await cp(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    // `hashSkillTree` 已在复制前拒绝越界/环路；canonical 不能保留指向来源的链接。
    dereference: true,
    filter: (entry) => path.basename(entry) !== ".git",
  });
}

/** Move root metadata opaquely, including worktree files and symlinks; never dereference it. */
export async function moveRootGitMetadata(source: string, destination: string): Promise<void> {
  const sourceGit = path.join(source, ".git");
  if (!(await pathExists(sourceGit))) return;
  const destinationGit = path.join(destination, ".git");
  if (await pathExists(destinationGit)) {
    throw conflictError("恢复目标已包含 .git 元数据，保留两份内容", { path: destinationGit });
  }
  await rename(sourceGit, destinationGit);
}
