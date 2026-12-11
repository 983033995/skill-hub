import { lstat, mkdir, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { normalizeSkillName, resolveAbsolutePath, SkillHubError } from "@skill-hub/shared";

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function pathError(message: string, details?: Record<string, unknown>): SkillHubError {
  return new SkillHubError({ code: "E_PATH", message, details });
}

export function conflictError(message: string, details?: Record<string, unknown>): SkillHubError {
  return new SkillHubError({ code: "E_CONFLICT", message, details });
}

export function configError(message: string, details?: Record<string, unknown>): SkillHubError {
  return new SkillHubError({ code: "E_CONFIG", message, details });
}

/** 输入路径不可依赖 `..` 穿越；调用方可用绝对路径或 `./relative`。 */
export function assertNoPathTraversal(raw: string, label: string): void {
  if (typeof raw !== "string" || !raw.trim()) {
    throw pathError(`${label} 不能为空`);
  }
  if (raw.includes("\0")) {
    throw pathError(`${label} 不能包含 NUL`, { value: raw });
  }
  if (raw.replace(/\\/g, "/").split("/").includes("..")) {
    throw pathError(`${label} 不允许包含路径穿越`, { value: raw });
  }
}

export function resolveManagedPath(raw: string, label: string): string {
  assertNoPathTraversal(raw, label);
  return resolveAbsolutePath(raw);
}

export function assertSafeSkillName(raw: string): string {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
    throw pathError("skill 名称无效", { name: raw });
  }
  if (raw.includes("/") || raw.includes("\\") || raw === "." || raw === "..") {
    throw pathError("skill 名称不能包含路径", { name: raw });
  }
  return normalizeSkillName(raw);
}

export function normalizeRequestedNames(names: string[] | undefined): string[] | undefined {
  if (names === undefined) return undefined;
  if (!Array.isArray(names)) throw configError("names 必须是数组");
  const selected = names.map(assertSafeSkillName);
  if (new Set(selected).size !== selected.length) {
    throw configError("names 包含规范化后重复的 skill 名称", { names });
  }
  return selected;
}

export function isInside(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function assertInside(root: string, child: string, label: string): void {
  if (!isInside(root, child)) {
    throw pathError(`${label} 越出受管根目录`, { root, path: child });
  }
}

export function safeChild(root: string, name: string, label: string): string {
  const child = path.resolve(root, name);
  assertInside(root, child, label);
  return child;
}

export function assertSafeSubpath(value: string): void {
  if (typeof value !== "string" || !value || value.includes("\0")) {
    throw configError("来源 subpath 无效", { subpath: value });
  }
  if (value === ".") return;
  if (path.isAbsolute(value) || value.replace(/\\/g, "/").split("/").includes("..")) {
    throw pathError("来源 subpath 不允许路径穿越", { subpath: value });
  }
}

export function pathFromSubpath(root: string, subpath: string): string {
  assertSafeSubpath(subpath);
  const child = path.resolve(root, subpath);
  assertInside(root, child, "来源 skill");
  return child;
}

export function relativeSubpath(root: string, child: string): string {
  const relative = path.relative(root, child);
  if (relative === "") return ".";
  assertSafeSubpath(relative);
  return relative.split(path.sep).join("/");
}

export async function rootForRead(
  raw: string,
  label: string,
): Promise<{ path: string; exists: boolean }> {
  const absolute = resolveManagedPath(raw, label);
  try {
    const info = await stat(absolute);
    if (!info.isDirectory()) throw pathError(`${label} 不是目录`, { path: absolute });
    // 根本身可以是用户显式配置的 symlink，后续 child 以 realpath 为边界。
    return { path: await realpath(absolute), exists: true };
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { path: absolute, exists: false };
    throw error;
  }
}

export async function ensureRoot(raw: string, label: string): Promise<string> {
  const absolute = resolveManagedPath(raw, label);
  await mkdir(absolute, { recursive: true, mode: 0o700 });
  const info = await stat(absolute);
  if (!info.isDirectory()) throw pathError(`${label} 不是目录`, { path: absolute });
  return realpath(absolute);
}

export async function ensureDirectDirectory(dir: string, label: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw pathError(`${label} 不能是 symlink 或普通文件`, { path: dir });
  }
}

export async function directoryExists(pathname: string): Promise<boolean> {
  try {
    const info = await lstat(pathname);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

export async function unlinkIfPresent(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}
