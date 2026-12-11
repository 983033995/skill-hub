import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import {
  readUsageReport,
  resolveUsageLog,
  type SkillUsageEvent,
  type UsageOrigin,
} from "@skill-hub/core";
import { skillContextCost } from "@skill-hub/router";
import { SkillHubError, getDefaultHubHome } from "@skill-hub/shared";
import { printJson, printLines } from "../output.js";

function integer(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new SkillHubError({ code: "E_CONFIG", message: "数值参数须为非负安全整数" });
  return Number(value);
}

type UsageOptions = Parameters<typeof readUsageReport>[0];
type UsageReport = Awaited<ReturnType<typeof readUsageReport>>;
type AdoptionPeriod = "day" | "week";
const DAY_MS = 86_400_000;

function bucketAdoption(
  raw: string,
  report: UsageReport,
  options: UsageOptions,
  now: Date,
  period: AdoptionPeriod,
) {
  const skipped = new Set(report.issues.map((issue) => issue.line));
  const cutoff = options.days === undefined ? -Infinity : now.getTime() - options.days * DAY_MS;
  const buckets = new Map<string, UsageReport["adoption"]>();
  for (const [index, line] of raw.split("\n").entries()) {
    if (!line.trim() || skipped.has(index + 1)) continue;
    const event = JSON.parse(line) as SkillUsageEvent;
    const at = Date.parse(event.at);
    if (
      at < cutoff ||
      (options.origin && options.origin !== event.origin) ||
      (options.name && options.name !== event.name && !event.candidates?.includes(options.name)) ||
      event.operation !== "read"
    )
      continue;
    const notFound =
      !event.success &&
      event.errorCode === "E_NOT_FOUND" &&
      (event.kind === undefined || event.kind === "body") &&
      (event.phase === undefined || event.phase === "initial");
    if (!notFound && !(event.success && event.kind === "body" && event.phase === "initial"))
      continue;
    const day = new Date(at);
    day.setUTCHours(0, 0, 0, 0);
    if (period === "week") day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    const start = day.toISOString().split("T")[0]!;
    let bucket = buckets.get(start);
    if (!bucket) {
      bucket = { top1: 0, top3: 0, matchedReads: 0, directReads: 0, notFound: 0 };
      buckets.set(start, bucket);
    }
    if (notFound) bucket.notFound++;
    else if (event.searchRank === undefined) bucket.directReads++;
    else {
      bucket.matchedReads++;
      if (event.searchRank === 1) bucket.top1++;
      if (event.searchRank <= 3) bucket.top3++;
    }
  }
  return {
    period,
    timezone: "UTC",
    buckets: [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([start, counts]) => ({ start, ...counts })),
  };
}

async function readAdoptionReport(options: UsageOptions, period: AdoptionPeriod) {
  const file = resolveUsageLog(options.file);
  const now = new Date();
  const changed = () =>
    new SkillHubError({ code: "E_CONFIG", message: "读取期间 usage 日志变化，请重试" });
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  try {
    const before = await handle?.stat({ bigint: true });
    const report = await readUsageReport({ ...options, now });
    if (report.exists !== Boolean(before)) throw changed();
    if (!handle || !before) {
      return { ...report, adoptionTrend: bucketAdoption("", report, options, now, period) };
    }
    // Use the existing report's schema validation and bad-line diagnostics. Only aggregate
    // the same file generation, and bound the second read even if an append races it.
    if (!before.isFile() || before.size > 32n * 1024n * 1024n) throw changed();
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await lstat(file, { bigint: true });
    if (
      BigInt(length) !== before.size ||
      !after.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw changed();
    return {
      ...report,
      adoptionTrend: bucketAdoption(
        bytes.subarray(0, length).toString("utf8"),
        report,
        options,
        now,
        period,
      ),
    };
  } finally {
    await handle?.close();
  }
}

export async function runUsage(options: {
  json: boolean;
  name?: string;
  file?: string;
  days?: string;
  origin?: string;
  adoption?: string | boolean;
}) {
  const file =
    options.file ??
    process.env.SKILL_HUB_USAGE_LOG ??
    path.join(getDefaultHubHome(), "usage.jsonl");
  const filters = {
    file,
    days: integer(options.days),
    name: options.name,
    origin: options.origin as UsageOrigin | undefined,
  };
  const period = options.adoption === true ? "day" : options.adoption;
  if (period !== undefined && period !== "day" && period !== "week") {
    throw new SkillHubError({ code: "E_CONFIG", message: "--adoption 仅接受 day 或 week" });
  }
  const observed = period ? await readAdoptionReport(filters, period) : undefined;
  const trend = observed?.adoptionTrend;
  const report = {
    ...(observed ?? (await readUsageReport(filters))),
    recordingEnabled: Boolean(process.env.SKILL_HUB_USAGE_LOG),
  };
  if (options.json) printJson(report);
  else
    printLines([
      `Hub使用观测 complete=${report.complete} exists=${report.exists} recordingEnabled=${report.recordingEnabled}`,
      `日志: ${report.file}；最早可见记录: ${report.recordedSince ?? "未知"}`,
      `search=${report.searchCalls} read=${report.readCalls} errors=${report.errors}`,
      `采纳观测（首段读取次数）: Top-1=${report.adoption.top1} Top-3=${report.adoption.top3} 匹配=${report.adoption.matchedReads} 未匹配=${report.adoption.directReads}；读取未找到=${report.adoption.notFound}`,
      ...(trend
        ? [
            `采纳趋势（UTC，${trend.period === "day" ? "按日" : "按周，从周一开始"}）`,
            ...trend.buckets.map(
              (bucket) =>
                `${bucket.start} Top-1=${bucket.top1} Top-3=${bucket.top3} 匹配=${bucket.matchedReads} 未匹配=${bucket.directReads} 未找到=${bucket.notFound}`,
            ),
          ]
        : []),
      ...report.skills.map(
        (s) =>
          `${s.name} [${s.origin}] 候选出现=${s.appearances} 正文首段=${s.initialBodyReads} 续读=${s.continuationBodyReads} 附件=${s.attachmentReads} 错误=${s.errors} 返回文本粗估tokens=${s.estimatedReturnedTokens} 最近读取=${s.lastReadAt ?? "未知"}`,
      ),
      ...report.issues.map((i) => `日志第${i.line}行 ${i.code}`),
      "匹配仅关联同入口进程内近期搜索；未匹配含旧日志。首段次数不代表会话或模型采用。未记录历史未知；Token为启发式估算，模型真实Token和费用未知。",
    ]);
  return report.complete ? 0 : 3;
}
export async function runContextCost(options: {
  json: boolean;
  name?: string;
  catalogPath?: string;
  configPath?: string;
  maxChars?: string;
  contextWindow?: string;
}) {
  const report = await skillContextCost({
    ...options,
    maxChars: integer(options.maxChars),
    contextWindow: integer(options.contextWindow),
  });
  if (options.json) printJson(report);
  else
    printLines([
      `静态上下文粗估 (${report.method}) complete=${report.complete}`,
      `元数据合计≈${report.metadataTotalEstimatedTokens} tokens；首段maxChars=${report.maxChars}；contextWindow=${report.contextWindow ?? "未指定"}`,
      ...report.items.map(
        (s) =>
          `${s.name} 元数据≈${s.metadata.estimatedTokens} 正文全文≈${s.fullBody?.estimatedTokens ?? "未知"} 首段≈${s.initialPage?.estimatedTokens ?? "未知"} tokens${s.initialPageContextPercent === null ? "" : ` 首段占窗口≈${s.initialPageContextPercent}%`}${s.errorCode ? ` ${s.errorCode}` : ""}`,
      ),
      "粗略比较值，不是tokenizer/模型账单。附件、工具定义、封装、历史与缓存不计；不代表全库会被注入。",
    ]);
  return report.complete ? 0 : 3;
}
