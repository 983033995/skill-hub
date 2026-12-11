/** Offline draft recall evaluation. Uses metadata only, never reads/executes Skill bodies. */
import console from "node:console";
import process from "node:process";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readCatalog, catalogHash, catalogToSkillMetas } from "../packages/core/dist/index.js";
import { Bm25Router } from "../packages/router/dist/bm25.js";
import { canonicalizePath } from "../packages/shared/dist/paths.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
let parsed;
try {
  parsed = parseArgs({
    args,
    options: { dataset: { type: "string" } },
    allowPositionals: true,
  });
} catch {
  // Print usage without echoing a potentially private path or other argument.
}
const [catalogArgument, outputArgument] = parsed?.positionals ?? [];
if (!catalogArgument || parsed.positionals.length > 2 || parsed.values.dataset === "") {
  console.error("用法: pnpm eval:router -- <catalog.json> [report.json] [--dataset <path>]");
  console.error("该评估需要显式提供 catalog 路径，不会读取默认用户 Hub。");
  process.exitCode = 2;
  process.exit();
}
const catalogPath = path.resolve(catalogArgument);
const datasetPath = parsed.values.dataset
  ? path.resolve(parsed.values.dataset)
  : path.join(repo, "evals/router/recall.v1.json");
const outputPath = outputArgument ? path.resolve(outputArgument) : undefined;
if (outputPath) {
  await assertReportDoesNotOverwriteInput(outputPath, [catalogPath, datasetPath]);
  await preflightReportPath(outputPath);
}
const catalog = await readCatalog(catalogPath);
const dataset = JSON.parse(await readFile(datasetPath, "utf8"));
assert(
  dataset?.version === 1 && Array.isArray(dataset.cases) && dataset.cases.length,
  "Expected a nonempty labeled version 1 dataset",
);
const skills = catalogToSkillMetas(catalog);
const names = new Set(skills.map((skill) => skill.name));
for (const [index, task] of dataset.cases.entries()) {
  assert(
    task &&
      typeof task.id === "string" &&
      task.id.trim() &&
      typeof task.query === "string" &&
      task.query.trim() &&
      ["required", "none", "ambiguous"].includes(task.kind) &&
      Array.isArray(task.expectedAnyOf) &&
      task.expectedAnyOf.every((name) => typeof name === "string") &&
      (task.kind === "none") === (task.expectedAnyOf.length === 0),
    `Invalid labeled dataset case at index ${index}`,
  );
  for (const expected of task.expectedAnyOf)
    assert(names.has(expected), `Missing labeled Skill: ${expected}`);
}

// Frozen pre-change token rules; comparisons share current metadata to isolate ranking changes.
function legacyTokens(text) {
  const seen = new Set();
  const push = (token) => {
    if (token && !(/^\d+$/.test(token) && token.length < 2)) seen.add(token);
  };
  for (const match of text.toLowerCase().matchAll(/[a-z0-9][a-z0-9._-]*/g)) {
    push(match[0]);
    for (const part of match[0].split(/[-_.]+/)) if (part.length >= 2) push(part);
  }
  for (const match of text.toLowerCase().matchAll(/[\u4e00-\u9fff]+/g))
    for (let i = 0; i < match[0].length; i++) {
      push(match[0][i]);
      if (i + 1 < match[0].length) push(match[0].slice(i, i + 2));
    }
  return [...seen];
}
const current = new Bm25Router();
const currentBuildStarted = performance.now();
await current.build(skills);
const currentBuildMs = performance.now() - currentBuildStarted;
function referenceRouter(weighted) {
  const artifact = current.toArtifact();
  artifact.df = {};
  for (const doc of artifact.docs) {
    doc.tf = {};
    const fields = weighted
      ? [
          [doc.meta.name, 3],
          [doc.meta.description, 1],
          [(doc.meta.keywords ?? []).join(" "), 3],
        ]
      : [
          [
            `${doc.meta.name} ${doc.meta.name} ${doc.meta.name} ${doc.meta.description} ${(doc.meta.keywords ?? []).join(" ")}`,
            1,
          ],
        ];
    for (const [text, weight] of fields)
      for (const term of legacyTokens(text)) doc.tf[term] = (doc.tf[term] ?? 0) + weight;
    doc.length = Object.values(doc.tf).reduce((sum, tf) => sum + tf, 0) || 1;
    for (const term of Object.keys(doc.tf)) artifact.df[term] = (artifact.df[term] ?? 0) + 1;
  }
  artifact.avgdl = artifact.docs.reduce((sum, doc) => sum + doc.length, 0) / artifact.docs.length;
  return Bm25Router.fromArtifact(artifact);
}
const report = {
  generatedAt: new Date().toISOString(),
  catalogHash: catalogHash(catalog),
  skillCount: skills.length,
  labelStatus: dataset.labelStatus,
  mode: "offline-bm25-only",
  variants: [],
  notes:
    "Reference variants use the same current metadata; not a historical before/after comparison. Legacy query tokens are space-separated so current query tokenization preserves the old unigram set. Catalog path is explicit; no default user catalog is read. Offline BM25 makes no model calls: measured cost is not applicable and Jev escalation rate is null. noneFalseRecallRate (also noneCandidateRate) counts none cases with any returned candidate; it does not measure activation. Rows contain query and Skill names; keep any saved report local. Draft labels are not a product quality guarantee.",
};
const preChangeBuildStarted = performance.now();
const preChange = referenceRouter(false);
const preChangeBuildMs = performance.now() - preChangeBuildStarted;
const weightedBuildStarted = performance.now();
const weighted = referenceRouter(true);
const weightedBuildMs = performance.now() - weightedBuildStarted;
for (const { variant, router, legacy, buildMs } of [
  { variant: "pre-change-ranking", router: preChange, legacy: true, buildMs: preChangeBuildMs },
  { variant: "weighted-with-unigrams", router: weighted, legacy: true, buildMs: weightedBuildMs },
  { variant: "weighted-bigrams", router: current, legacy: false, buildMs: currentBuildMs },
]) {
  const rows = [];
  const queryLatenciesMs = [];
  for (const task of dataset.cases) {
    const tokens = legacyTokens(task.query);
    // Duplicate a single legacy token so its control query bypasses the new single-char fallback;
    // query token deduplication keeps the original term set and old artifact term statistics.
    const referenceQuery =
      tokens.length === 1 && /^[\u4e00-\u9fff]$/.test(tokens[0])
        ? `${tokens[0]} ${tokens[0]}`
        : tokens.join(" ");
    const queryStarted = performance.now();
    const hits = await router.query({ text: legacy ? referenceQuery : task.query, topK: 5 });
    queryLatenciesMs.push(performance.now() - queryStarted);
    const top5 = hits.map((hit) => hit.name);
    rows.push({
      id: task.id,
      query: task.query,
      kind: task.kind,
      expectedAnyOf: task.expectedAnyOf,
      top5,
      hitAt1: task.expectedAnyOf.includes(top5[0]),
      hitAt3: top5.slice(0, 3).some((name) => task.expectedAnyOf.includes(name)),
      hitAt5: top5.some((name) => task.expectedAnyOf.includes(name)),
      returnedCandidates: top5.length,
    });
  }
  const required = rows.filter((row) => row.kind === "required");
  const none = rows.filter((row) => row.kind === "none");
  const ambiguous = rows.filter((row) => row.kind === "ambiguous");
  const recallAt1 = rate(required, (row) => row.hitAt1);
  const noneFalseRecallRate = rate(none, (row) => row.returnedCandidates > 0);
  report.variants.push({
    variant,
    metrics: {
      requiredCount: required.length,
      hitAt1: recallAt1,
      recallAt1,
      recallAt3: rate(required, (row) => row.hitAt3),
      recallAt5: rate(required, (row) => row.hitAt5),
      noneCount: none.length,
      noneCandidateRate: noneFalseRecallRate,
      noneFalseRecallRate,
      ambiguousCount: ambiguous.length,
      ambiguousHitAt5: rate(ambiguous, (row) => row.hitAt5),
      falseActivationRate: null,
      queryLatencyMs: {
        p50: percentile(queryLatenciesMs, 0.5),
        p95: percentile(queryLatenciesMs, 0.95),
        total: queryLatenciesMs.reduce((sum, value) => sum + value, 0),
      },
      indexBuildLatencyMs: buildMs,
      modelCalls: 0,
      measuredCostUsd: null,
      costStatus: "not-applicable-offline",
      escalationRate: null,
      escalationStatus: "not-applicable-bm25-has-no-jev-decision",
    },
    rows,
  });
}
if (outputPath) {
  await writeReportAtomically(outputPath, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ ok: true, outputPath, variants: report.variants }, null, 2));
} else {
  console.log(JSON.stringify(report, null, 2));
}

function rate(rows, hit) {
  return rows.length ? rows.filter(hit).length / rows.length : null;
}

function percentile(values, quantile) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)].toFixed(3));
}

async function assertReportDoesNotOverwriteInput(outputPath, inputPaths) {
  const canonicalOutputPath = await canonicalizePath(outputPath);
  for (const inputPath of inputPaths) {
    if (canonicalOutputPath === (await canonicalizePath(inputPath))) {
      throw Object.assign(new Error("Evaluation report must not overwrite an input file"), {
        code: "E_EVAL_OUTPUT",
      });
    }
  }
}

async function preflightReportPath(outputPath) {
  const directory = path.dirname(outputPath);
  await mkdir(directory, { recursive: true });
  await assertRegularReportTarget(outputPath);
  const probe = path.join(directory, `.router-eval-preflight-${randomUUID()}.tmp`);
  try {
    await writeFile(probe, "", { encoding: "utf8", flag: "wx", mode: 0o600 });
  } finally {
    await rm(probe, { force: true });
  }
}

async function writeReportAtomically(outputPath, serialized) {
  await assertRegularReportTarget(outputPath);
  const directory = path.dirname(outputPath);
  await mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `.router-eval-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporary, outputPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function assertRegularReportTarget(outputPath) {
  try {
    const existing = await lstat(outputPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw Object.assign(
        new Error("Evaluation report output must be a regular file, not a symlink or directory"),
        { code: "E_EVAL_OUTPUT" },
      );
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
