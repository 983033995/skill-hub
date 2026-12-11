import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { canonicalizePath, SkillHubError } from "@skill-hub/shared";

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const LOCK_RETRIES = 8;
const SAFE_OPEN = constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface EvalSearchRef {
  readonly file: string;
  readonly generation: string;
  readonly id: string;
}

function configError(message: string) {
  return new SkillHubError({ code: "E_CONFIG", message });
}

function hasCode(error: unknown, code: string) {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

async function targetPath(raw: string) {
  if (!path.isAbsolute(raw) || !raw.endsWith(".jsonl") || raw.includes("\0"))
    throw configError("评测记录需要显式绝对 .jsonl 路径");
  const file = path.normalize(raw);
  const basename = path.basename(file);
  const target = path.join(await canonicalizePath(path.dirname(file)), basename);
  const usage = process.env.SKILL_HUB_USAGE_LOG;
  if (
    basename.toLowerCase() === "usage.jsonl" ||
    (usage &&
      path.isAbsolute(usage) &&
      target.toLowerCase() === (await canonicalizePath(usage)).toLowerCase())
  ) {
    throw configError("评测记录必须与 usage 日志分开");
  }
  return target;
}

async function acquireLock(file: string): Promise<FileHandle> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await open(
        file,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | SAFE_OPEN,
        0o600,
      );
    } catch (error) {
      if (!hasCode(error, "EEXIST") || attempt >= LOCK_RETRIES) throw error;
      await setTimeout(10);
    }
  }
}

async function generationOf(handle: FileHandle, size: number): Promise<string | undefined> {
  if (!size) return;
  const head = Buffer.alloc(Math.min(size, MAX_LINE_BYTES));
  const { bytesRead } = await handle.read(head, 0, head.length, 0);
  const newline = head.subarray(0, bytesRead).indexOf(10);
  if (newline < 0) throw configError("现有文件缺少完整的评测记录首行");
  const first: unknown = JSON.parse(head.subarray(0, newline).toString("utf8"));
  if (
    !first ||
    typeof first !== "object" ||
    !("version" in first && first.version === 1 && "type" in first && first.type === "search") ||
    !(
      "id" in first &&
      typeof first.id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(first.id)
    ) ||
    !("query" in first && typeof first.query === "string") ||
    !("candidates" in first && Array.isArray(first.candidates))
  ) {
    throw configError("现有文件不是评测记录");
  }
  return first.id;
}

// Use one filesystem lock for append/clear across processes, including aliases of parent directories.
async function withCapture<T>(
  raw: string | undefined,
  create: boolean,
  action: (handle: FileHandle, file: string, size: number) => Promise<T>,
): Promise<T | undefined> {
  if (!raw) return;
  const file = await targetPath(raw);
  if (create) await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lockPath = file + ".lock";
  let lock: FileHandle;
  try {
    lock = await acquireLock(lockPath);
  } catch (error) {
    if (!create && hasCode(error, "ENOENT")) return;
    throw error;
  }
  try {
    let handle: FileHandle;
    try {
      handle = await open(
        file,
        constants.O_APPEND | constants.O_RDWR | SAFE_OPEN | (create ? constants.O_CREAT : 0),
        0o600,
      );
    } catch (error) {
      if (!create && hasCode(error, "ENOENT")) return;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600)
        throw configError("评测记录必须是权限 0600 且无硬链接的普通文件");
      return await action(handle, file, info.size);
    } finally {
      await handle.close();
    }
  } finally {
    try {
      await lock.close();
    } finally {
      await unlink(lockPath);
    }
  }
}

function serialize(record: object) {
  const line = Buffer.from(JSON.stringify(record) + "\n");
  if (line.length > MAX_LINE_BYTES) throw configError("单条评测记录超过 64 KiB 上限");
  return line;
}

async function appendLine(handle: FileHandle, size: number, line: Buffer) {
  if (size + line.length > MAX_FILE_BYTES) throw configError("评测记录达到 32 MiB 上限");
  if (size) {
    const last = Buffer.alloc(1);
    const { bytesRead } = await handle.read(last, 0, 1, size - 1);
    if (bytesRead !== 1 || last[0] !== 10) throw configError("评测记录末行不完整");
  }
  const { bytesWritten } = await handle.write(line);
  if (bytesWritten !== line.length) throw configError("评测记录仅写入部分数据");
}

/** Local only; no query data is sent to the usage logger. */
export async function appendEvalSearch(
  query: string,
  candidates: string[],
): Promise<EvalSearchRef | undefined> {
  const raw = process.env.SKILL_HUB_EVAL_CAPTURE;
  if (!raw) return;
  if (
    typeof query !== "string" ||
    !Array.isArray(candidates) ||
    candidates.some((name) => typeof name !== "string")
  ) {
    throw configError("评测搜索记录需要查询和候选名称");
  }
  const id = randomUUID();
  const line = serialize({ version: 1, type: "search", id, query, candidates });
  return withCapture(raw, true, async (handle, file, size) => {
    const generation = (await generationOf(handle, size)) ?? id;
    await appendLine(handle, size, line);
    return { file, generation, id };
  });
}

export async function appendEvalAdoption(ref: EvalSearchRef, name: string, rank: number) {
  const raw = process.env.SKILL_HUB_EVAL_CAPTURE;
  if (!raw || (await targetPath(raw)) !== ref.file) return;
  if (typeof name !== "string" || !Number.isSafeInteger(rank) || rank < 1)
    throw configError("评测采纳记录需要 Skill 名称和有效排名");
  await withCapture(raw, false, async (handle, file, size) => {
    if (file !== ref.file || (await generationOf(handle, size)) !== ref.generation) return;
    const line = serialize({ version: 1, type: "adoption", searchId: ref.id, name, rank });
    await appendLine(handle, size, line);
  });
}

/** Explicitly clear only the configured capture; never create one during a clear. */
export async function clearEvalCapture(): Promise<boolean> {
  return (
    (await withCapture(process.env.SKILL_HUB_EVAL_CAPTURE, false, async (handle, _, size) => {
      if (!size) return false;
      await generationOf(handle, size);
      await handle.truncate(0);
      return true;
    })) ?? false
  );
}
