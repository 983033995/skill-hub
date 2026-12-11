import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, rename, writeFile } from "node:fs/promises";
import { resolveAbsolutePath, SkillHubError } from "@skill-hub/shared";
import {
  assertNoPathTraversal,
  assertSafeSkillName,
  assertSafeSubpath,
  configError,
  conflictError,
  ensureRoot,
  isErrno,
  safeChild,
  unlinkIfPresent,
} from "./helpers.js";
import { normalizeGithubUrl, validateGitRef } from "./source-input.js";
import type { ManagedLockFile, ManagedSourceLock } from "./types.js";

export const MANAGED_LOCK_FILENAME = "managed-lock.json";

export function validateManagedSourceLock(name: string, value: unknown): ManagedSourceLock {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw configError("managed lock skill 记录无效", { name });
  }
  const candidate = value as Partial<ManagedSourceLock>;
  const normalizedName = assertSafeSkillName(name);
  if (normalizedName !== name) {
    throw configError("managed lock skill 名称未规范化", { name });
  }
  if (candidate.type !== "local" && candidate.type !== "github") {
    throw configError("managed lock source type 无效", { name });
  }
  if (typeof candidate.subpath !== "string") {
    throw configError("managed lock 缺少 subpath", { name });
  }
  assertSafeSubpath(candidate.subpath);
  let overlayOf: string | undefined;
  if (candidate.overlayOf !== undefined) {
    if (typeof candidate.overlayOf !== "string") {
      throw configError("managed lock overlayOf 无效", { name });
    }
    overlayOf = assertSafeSkillName(candidate.overlayOf);
    if (overlayOf !== candidate.overlayOf || overlayOf === name) {
      throw configError("managed lock overlayOf 必须是不同的规范化 Skill 名称", {
        name,
        overlayOf: candidate.overlayOf,
      });
    }
  }
  if (
    typeof candidate.treeHash !== "string" ||
    !/^sha256:[0-9a-f]{64}$/i.test(candidate.treeHash)
  ) {
    throw configError("managed lock treeHash 无效", { name });
  }
  if (candidate.type === "local") {
    if (typeof candidate.path !== "string") {
      throw configError("本地 managed lock 缺少 path", { name });
    }
    assertNoPathTraversal(candidate.path, "managed lock path");
    if (
      candidate.url !== undefined ||
      candidate.commit !== undefined ||
      candidate.ref !== undefined
    ) {
      throw configError("本地 managed lock 不能包含 Git 字段", { name });
    }
    return {
      type: "local",
      path: resolveAbsolutePath(candidate.path),
      subpath: candidate.subpath,
      overlayOf,
      treeHash: candidate.treeHash,
    };
  }
  if (
    typeof candidate.url !== "string" ||
    typeof candidate.ref !== "string" ||
    typeof candidate.commit !== "string"
  ) {
    throw configError("GitHub managed lock 缺少 url/ref/commit", { name });
  }
  const url = normalizeGithubUrl(candidate.url);
  if (!url) throw configError("GitHub managed lock URL 无效", { name });
  return {
    type: "github",
    url,
    ref: validateGitRef(candidate.ref),
    commit: /^[0-9a-f]{40,64}$/i.test(candidate.commit)
      ? candidate.commit
      : (() => {
          throw configError("GitHub managed lock commit 无效", { name });
        })(),
    subpath: candidate.subpath,
    overlayOf,
    treeHash: candidate.treeHash,
  };
}

export async function readManagedLock(stateRoot: string): Promise<ManagedLockFile> {
  const lockPath = safeChild(stateRoot, MANAGED_LOCK_FILENAME, "managed lock");
  try {
    return await readManagedLockFile(lockPath, "managed lock");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { version: 1, skills: {} };
    throw error;
  }
}

async function readManagedLockFile(filePath: string, label: string): Promise<ManagedLockFile> {
  const info = await lstat(filePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw configError(`${label} 不能是 symlink 或目录`, { path: filePath });
  }
  const raw = await readFile(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new SkillHubError({
      code: "E_CONFIG",
      message: `${label} 不是有效 JSON`,
      details: { path: filePath },
      cause: error,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw configError(`${label} 必须是对象`, { path: filePath });
  }
  const root = parsed as { version?: unknown; skills?: unknown };
  if (
    root.version !== 1 ||
    !root.skills ||
    typeof root.skills !== "object" ||
    Array.isArray(root.skills)
  ) {
    throw configError(`${label} schema 无效`, { path: filePath });
  }
  const skills: Record<string, ManagedSourceLock> = {};
  for (const [name, source] of Object.entries(root.skills as Record<string, unknown>)) {
    skills[name] = validateManagedSourceLock(name, source);
  }
  return { version: 1, skills };
}

export interface ManagedLockInspection {
  lockPath: string;
  lockStatus: "present" | "unmanaged" | "unknown";
  lockValid: boolean;
  source: ManagedSourceLock | null;
  issues: string[];
}

export async function inspectManagedLockForReport(
  stateRoot: string,
  targetName: string,
): Promise<ManagedLockInspection> {
  const lockPath = safeChild(stateRoot, MANAGED_LOCK_FILENAME, "managed lock");
  let raw: string;
  try {
    const info = await lstat(lockPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw configError("managed lock 不能是 symlink 或目录", { path: lockPath });
    }
    const handle = await open(
      lockPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) {
        throw configError("managed lock 不能是 symlink 或目录", { path: lockPath });
      }
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return { lockPath, lockStatus: "unmanaged", lockValid: true, source: null, issues: [] };
    }
    return {
      lockPath,
      lockStatus: "unknown",
      lockValid: false,
      source: null,
      issues: [String(error)],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      lockPath,
      lockStatus: "unknown",
      lockValid: false,
      source: null,
      issues: [
        String(
          new SkillHubError({
            code: "E_CONFIG",
            message: "managed lock 不是有效 JSON",
            details: { path: lockPath },
            cause: error,
          }),
        ),
      ],
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      lockPath,
      lockStatus: "unknown",
      lockValid: false,
      source: null,
      issues: [String(configError("managed lock 必须是对象", { path: lockPath }))],
    };
  }
  const root = parsed as { version?: unknown; skills?: unknown };
  if (
    root.version !== 1 ||
    !root.skills ||
    typeof root.skills !== "object" ||
    Array.isArray(root.skills)
  ) {
    return {
      lockPath,
      lockStatus: "unknown",
      lockValid: false,
      source: null,
      issues: [String(configError("managed lock schema 无效", { path: lockPath }))],
    };
  }

  const entries = root.skills as Record<string, unknown>;
  let source: ManagedSourceLock | null = null;
  let lockStatus: "present" | "unmanaged" | "unknown" = "unmanaged";
  let lockValid = true;
  const issues: string[] = [];

  if (Object.hasOwn(entries, targetName)) {
    try {
      source = validateManagedSourceLock(targetName, entries[targetName]);
      lockStatus = "present";
    } catch (error) {
      lockStatus = "unknown";
      lockValid = false;
      issues.push(String(error));
    }
  }

  for (const [entryName, entryValue] of Object.entries(entries)) {
    if (entryName === targetName) continue;
    try {
      validateManagedSourceLock(entryName, entryValue);
    } catch (error) {
      lockValid = false;
      issues.push(String(error));
    }
  }

  return { lockPath, lockStatus, lockValid, source, issues };
}

export async function writeManagedLock(stateRoot: string, lock: ManagedLockFile): Promise<void> {
  const lockPath = safeChild(stateRoot, MANAGED_LOCK_FILENAME, "managed lock");
  const temporary = safeChild(
    stateRoot,
    `.managed-lock-${randomBytes(8).toString("hex")}.tmp`,
    "managed lock 临时文件",
  );
  try {
    await writeFile(temporary, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, lockPath);
  } finally {
    await unlinkIfPresent(temporary);
  }
}

export async function withStateLock<T>(
  stateDir: string,
  work: (stateRoot: string) => Promise<T>,
): Promise<T> {
  const stateRoot = await ensureRoot(stateDir, "stateDir");
  const lockPath = safeChild(stateRoot, ".managed.lock", "managed 原子锁");
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (isErrno(error, "EEXIST")) {
      throw conflictError("另一个 managed 操作正在运行", { lockPath });
    }
    throw error;
  }
  try {
    await handle.writeFile(`${process.pid}\n`);
    return await work(stateRoot);
  } finally {
    await handle.close();
    await unlinkIfPresent(lockPath);
  }
}

export function sourceIdentity(source: ManagedSourceLock) {
  return {
    type: source.type,
    path: source.path ?? null,
    url: source.url ?? null,
    ref: source.ref ?? null,
    commit: source.commit ?? null,
    subpath: source.subpath,
    treeHash: source.treeHash,
    overlayOf: source.overlayOf ?? null,
  };
}

function lockIdentity(lock: ManagedLockFile): string {
  return JSON.stringify(
    Object.keys(lock.skills)
      .sort()
      .map((name) => [name, sourceIdentity(lock.skills[name]!)]),
  );
}

export async function recheckManagedLock(
  stateRoot: string,
  expected: ManagedLockFile,
): Promise<void> {
  if (lockIdentity(await readManagedLock(stateRoot)) !== lockIdentity(expected)) {
    throw conflictError("来源锁在更新期间变化，拒绝覆盖；请重新预览", {});
  }
}
