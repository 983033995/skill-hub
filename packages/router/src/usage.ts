import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import {
  appendUsage,
  estimateContext,
  type SkillUsageEvent,
  type UsageOrigin,
} from "@skill-hub/core";
import { SkillHubError } from "@skill-hub/shared";

const scope = new AsyncLocalStorage<{ origin: UsageOrigin; record: boolean }>();
type UsageTarget = { origin: UsageOrigin; file: string };
type ObservedSearch = { file: string; at: number; candidates: string[] };
const SEARCH_BUFFER_SIZE = 32;
const SEARCH_TTL_MS = 600000;
const recentSearches = new Map<UsageOrigin, { entries: ObservedSearch[]; next: number }>();

function usageTarget(): UsageTarget | undefined {
  const file = process.env.SKILL_HUB_USAGE_LOG;
  const store = scope.getStore();
  if (file && store?.record !== false) return { file, origin: store?.origin ?? "library" };
}
export function withUsageScope<T>(origin: UsageOrigin, call: () => T, record = true): T {
  return scope.run({ origin, record }, call);
}

function rememberSearch(target: UsageTarget, candidates: string[]) {
  let buffer = recentSearches.get(target.origin);
  if (!buffer) {
    buffer = { entries: [], next: 0 };
    recentSearches.set(target.origin, buffer);
  }
  buffer.entries[buffer.next] = { file: target.file, at: performance.now(), candidates };
  buffer.next = (buffer.next + 1) % SEARCH_BUFFER_SIZE;
}

function matchSearch(target: UsageTarget, name: string) {
  const buffer = recentSearches.get(target.origin);
  if (!buffer) return;
  const now = performance.now();
  for (let i = 1; i <= buffer.entries.length; i++) {
    const entry = buffer.entries[(buffer.next - i + SEARCH_BUFFER_SIZE) % SEARCH_BUFFER_SIZE]!;
    const age = now - entry.at;
    // The ring is ordered by completion time on the same monotonic clock.
    if (age > SEARCH_TTL_MS) break;
    if (entry.file !== target.file) continue;
    const index = entry.candidates.indexOf(name);
    if (index >= 0) return { searchRank: index + 1, searchAgeMs: Math.floor(age) };
  }
}

async function record(
  target: UsageTarget,
  event: Omit<SkillUsageEvent, "version" | "at" | "origin">,
) {
  try {
    await appendUsage(target.file, {
      ...event,
      version: 1,
      at: new Date().toISOString(),
      origin: target.origin,
    });
  } catch {
    // Deliberately preserve the original operation; never print the private path or error detail.
    console.error(
      "[skill-hub usage] E_USAGE_WRITE: 本次记录失败，请检查日志路径、格式、权限或大小；原调用结果不受影响。",
    );
  }
}

interface ReadUsageRequest {
  file?: string;
  offset?: number;
  mode?: "full" | "outline";
  section?: string;
  ifNoneMatch?: string;
}

function readKind(
  file: string,
  outline: boolean,
  section: boolean,
): NonNullable<SkillUsageEvent["kind"]> {
  if (outline) return "outline";
  if (section) return "section";
  return path.posix.normalize(file.trim().replaceAll("\\", "/")).toLowerCase() === "skill.md"
    ? "body"
    : "attachment";
}

function readPhase(offset: number, conditional: boolean): NonNullable<SkillUsageEvent["phase"]> {
  return conditional ? "revalidate" : offset === 0 ? "initial" : "continuation";
}

export async function observeRead<
  T extends {
    name: string;
    body: string;
    file: string;
    offset: number;
    mode?: "outline";
    section?: object;
    notModified?: boolean;
    lead?: string;
    sections?: Array<{ title: string }>;
    coreSections?: Array<{ body: string }>;
  },
>(name: string, call: () => Promise<T>, request: ReadUsageRequest = {}): Promise<T> {
  const target = usageTarget();
  if (!target) return call();
  let result: T;
  try {
    result = await call();
  } catch (error) {
    const safeName =
      typeof name === "string" && /^[a-zA-Z0-9._-]{1,256}$/.test(name) ? name : undefined;
    await record(target, {
      operation: "read",
      name: safeName,
      success: false,
      kind: readKind(
        request.file ?? "SKILL.md",
        request.mode === "outline",
        request.section !== undefined,
      ),
      phase: readPhase(request.offset ?? 0, request.ifNoneMatch !== undefined),
      errorCode: error instanceof SkillHubError ? error.code : "E_INTERNAL",
    });
    throw error;
  }
  const kind = readKind(
    result.file,
    result.mode === "outline" || request.mode === "outline",
    result.section !== undefined,
  );
  const phase = readPhase(
    result.offset,
    result.notModified === true || request.ifNoneMatch !== undefined,
  );
  const text =
    result.mode === "outline"
      ? [
          result.lead ?? "",
          ...(result.sections ?? []).map(({ title }) => title),
          ...(result.coreSections ?? []).map(({ body }) => body),
        ].join("\n")
      : result.body;
  await record(target, {
    operation: "read",
    success: true,
    name: result.name,
    kind,
    phase,
    ...(kind === "body" && phase === "initial" ? matchSearch(target, result.name) : undefined),
    content: estimateContext(text),
  });
  return result;
}

export async function observeSearch<T extends { results: Array<{ name: string }> }>(
  call: () => Promise<T>,
): Promise<T> {
  const target = usageTarget();
  if (!target) return call();
  let result: T;
  try {
    result = await call();
  } catch (error) {
    await record(target, {
      operation: "search",
      success: false,
      errorCode: error instanceof SkillHubError ? error.code : "E_INTERNAL",
    });
    throw error;
  }
  const candidates = result.results.map((r) => r.name);
  rememberSearch(target, candidates);
  await record(target, {
    operation: "search",
    success: true,
    candidates,
  });
  return result;
}
