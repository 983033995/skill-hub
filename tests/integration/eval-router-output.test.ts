import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  appendUsage,
  buildCatalog,
  estimateContext,
  writeCatalog,
  type SkillUsageEvent,
} from "@skill-hub/core";
import { afterEach, describe, expect, it } from "vitest";

const exec = promisify(execFile);
const roots: string[] = [];
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const datasetPath = path.join(repo, "evals/router/recall.v1.json");
const evaluator = path.join(repo, "scripts/eval-router.mjs");
const cli = path.join(repo, "apps/cli/dist/index.js");
const captureModule = pathToFileURL(path.join(repo, "packages/core/dist/eval-capture.js")).href;

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("offline router evaluation report output", () => {
  it("uses an explicitly labeled dataset and measures required recall and none false recall", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-hub-private-dataset-"));
    roots.push(root);
    const catalog = path.join(root, "catalog.json");
    await writeCatalog(
      catalog,
      buildCatalog(
        ["alpha", "beta", "gamma"].map((name) => ({
          name,
          description: "Synthesis of lantern material",
          path: `/synthetic/${name}`,
          hash: `sha256:${"0".repeat(64)}`,
          mtimeMs: 0,
        })),
      ),
    );
    const dataset = JSON.stringify({
      version: 1,
      labelStatus: "synthetic fixture",
      cases: [
        { id: "required", query: "lantern", kind: "required", expectedAnyOf: ["alpha"] },
        { id: "required-third", query: "lantern", kind: "required", expectedAnyOf: ["gamma"] },
        { id: "none-returned", query: "lantern", kind: "none", expectedAnyOf: [] },
        { id: "none-empty", query: "unrelated", kind: "none", expectedAnyOf: [] },
      ],
    });
    const custom = path.join(root, "custom.json");
    await writeFile(custom, dataset);
    const { stdout } = await exec(
      process.execPath,
      [evaluator, "--dataset", "custom.json", catalog],
      { cwd: root },
    );
    const report = JSON.parse(stdout);
    expect(report.labelStatus).toBe("synthetic fixture");
    expect(report.variants).toHaveLength(3);
    for (const variant of report.variants) {
      expect(variant.metrics).toMatchObject({
        recallAt1: 0.5,
        recallAt3: 1,
        hitAt1: 0.5,
        recallAt5: 1,
        noneCount: 2,
        noneFalseRecallRate: 0.5,
        noneCandidateRate: 0.5,
        falseActivationRate: null,
        ambiguousHitAt5: null,
      });
    }
    const alias = path.join(root, "alias");
    await symlink(root, alias, "dir");
    const blocked = await exec(
      process.execPath,
      [evaluator, catalog, path.join(alias, "custom.json"), "--dataset", custom],
      { cwd: root },
    ).catch((error) => error);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("must not overwrite an input file");
    expect(await readFile(custom, "utf8")).toBe(dataset);
    const invalid = await exec(process.execPath, [evaluator, catalog, "--dataset"], {
      cwd: root,
    }).catch((error) => error);
    expect(invalid.code).toBe(2);
  });

  it("rejects reports that alias the catalog or dataset before reading or writing either", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-hub-offline-eval-guard-"));
    roots.push(root);
    const catalogPath = path.join(root, "catalog.json");
    const catalogBefore = "protected-catalog-fixture\n";
    await writeFile(catalogPath, catalogBefore, "utf8");
    const datasetBefore = await readFile(datasetPath, "utf8");
    const aliasDirectory = path.join(root, "dataset-alias");
    await symlink(path.dirname(datasetPath), aliasDirectory, "dir");

    const sameCatalog = await exec(process.execPath, [evaluator, catalogPath, catalogPath], {
      cwd: root,
    }).catch((error) => error);
    expect(sameCatalog.code).toBe(1);
    expect(String(sameCatalog.stderr)).toContain("must not overwrite an input file");
    expect(await readFile(catalogPath, "utf8")).toBe(catalogBefore);

    const datasetAlias = path.join(aliasDirectory, path.basename(datasetPath));
    const sameDataset = await exec(
      process.execPath,
      [evaluator, path.join(root, "missing.json"), datasetAlias],
      {
        cwd: root,
      },
    ).catch((error) => error);
    expect(sameDataset.code).toBe(1);
    expect(String(sameDataset.stderr)).toContain("must not overwrite an input file");
    expect(await readFile(datasetPath, "utf8")).toBe(datasetBefore);
  });

  it("rejects symlink targets and permits replacement of an ordinary report file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-hub-offline-eval-report-"));
    roots.push(root);
    const dataset = JSON.parse(await readFile(datasetPath, "utf8")) as {
      cases: Array<{ expectedAnyOf: string[] }>;
    };
    const names = [...new Set(dataset.cases.flatMap((task) => task.expectedAnyOf))];
    const catalogPath = path.join(root, "catalog.json");
    await writeCatalog(
      catalogPath,
      buildCatalog(
        names.map((name) => ({
          name,
          description: `Synthetic description for ${name}.`,
          path: `/synthetic/${name}`,
          hash: `sha256:${"0".repeat(64)}`,
          mtimeMs: 0,
          keywords: [name],
        })),
      ),
    );

    const symlinkTarget = path.join(root, "protected-report-target.json");
    const symlinkPath = path.join(root, "report-link.json");
    await writeFile(symlinkTarget, "protected-target\n", "utf8");
    await symlink(symlinkTarget, symlinkPath);
    const symlinkResult = await exec(process.execPath, [evaluator, catalogPath, symlinkPath], {
      cwd: root,
    }).catch((error) => error);
    expect(symlinkResult.code).toBe(1);
    expect(String(symlinkResult.stderr)).toContain("regular file");
    expect(await readFile(symlinkTarget, "utf8")).toBe("protected-target\n");
    expect((await lstat(symlinkPath)).isSymbolicLink()).toBe(true);

    const reportPath = path.join(root, "report.json");
    await writeFile(reportPath, "previous report\n", "utf8");
    await exec(process.execPath, [evaluator, catalogPath, reportPath], { cwd: root });
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      mode: string;
      variants: unknown[];
    };
    expect(report).toMatchObject({ mode: "offline-bm25-only" });
    expect(report.variants).toHaveLength(3);
  });
});

describe("CLI usage adoption trend", () => {
  it("keeps aggregate counts across UTC day/week boundaries and ignores ineligible or bad rows", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-hub-cli-adoption-"));
    roots.push(root);
    const file = path.join(root, "usage.jsonl");
    const start: SkillUsageEvent = {
      version: 1,
      at: "2024-01-07T23:59:00.000Z",
      origin: "mcp",
      operation: "read",
      success: true,
      name: "alpha",
      kind: "body",
      phase: "initial",
      content: estimateContext("fixture"),
      searchRank: 1,
    };
    const monday = "2024-01-08T00:00:00.000Z";
    for (const event of [
      start,
      { ...start, at: monday, searchRank: 3 },
      { ...start, at: monday, searchRank: undefined },
      { ...start, at: monday, searchRank: undefined, success: false, errorCode: "E_NOT_FOUND" },
      { ...start, at: monday, kind: "outline", searchRank: undefined } as const,
      { ...start, at: monday, origin: "cli" } as const,
    ])
      await appendUsage(file, event);
    await writeFile(file, "{invalid row}\n", { flag: "a" });
    const options = { cwd: root };
    const args = [cli, "usage", "alpha", "--log", file, "--origin", "mcp"];
    const plain = await exec(process.execPath, [...args, "--json"], options).catch(
      (error) => error,
    );
    expect(plain.code).toBe(3);
    expect(JSON.parse(plain.stdout)).not.toHaveProperty("adoptionTrend");
    const daily = await exec(process.execPath, [...args, "--adoption", "--json"], options).catch(
      (error) => error,
    );
    const first = { top1: 1, top3: 1, matchedReads: 1, directReads: 0, notFound: 0 };
    const second = { top1: 0, top3: 1, matchedReads: 1, directReads: 1, notFound: 1 };
    expect(daily.code).toBe(3);
    expect(JSON.parse(daily.stdout)).toMatchObject({
      complete: false,
      adoption: { top1: 1, top3: 2, matchedReads: 2, directReads: 1, notFound: 1 },
      adoptionTrend: {
        period: "day",
        timezone: "UTC",
        buckets: [
          { start: "2024-01-07", ...first },
          { start: "2024-01-08", ...second },
        ],
      },
    });
    const weekly = await exec(
      process.execPath,
      [...args, "--adoption", "week", "--json"],
      options,
    ).catch((error) => error);
    expect(JSON.parse(weekly.stdout).adoptionTrend).toEqual({
      period: "week",
      timezone: "UTC",
      buckets: [
        { start: "2024-01-01", ...first },
        { start: "2024-01-08", ...second },
      ],
    });
    const text = await exec(process.execPath, [...args, "--adoption=week"], options).catch(
      (error) => error,
    );
    expect(text.stdout).toContain("2024-01-08 Top-1=0 Top-3=1");
    const filtered = await exec(
      process.execPath,
      [...args, "--adoption", "--days", "1", "--json"],
      options,
    ).catch((error) => error);
    expect(JSON.parse(filtered.stdout).adoptionTrend.buckets).toEqual([]);
    const missing = await exec(
      process.execPath,
      [cli, "usage", "--log", path.join(root, "missing.jsonl"), "--adoption", "--json"],
      options,
    );
    expect(JSON.parse(missing.stdout)).toMatchObject({
      exists: false,
      adoptionTrend: { buckets: [] },
    });
  });
});

it("dispatches outline, section and conditional reads for an archived Skill in the CLI", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "skill-hub-cli-read-flags-"));
  roots.push(root);
  const catalog = path.join(root, "catalog.json");
  const body = "Intro\n\n# Access notes\nSynthetic section\n";
  await writeFile(path.join(root, "SKILL.md"), body);
  await writeCatalog(
    catalog,
    buildCatalog([
      {
        name: "alpha",
        description: "Read fixture",
        path: root,
        hash: `sha256:${"0".repeat(64)}`,
        mtimeMs: 0,
        provenance: { status: "archived" },
      },
    ]),
  );
  const read = async (...args: string[]) =>
    JSON.parse(
      (
        await exec(
          process.execPath,
          [cli, "read", "alpha", "--catalog", catalog, "--json", ...args],
          { cwd: root },
        )
      ).stdout,
    );
  const outline = await read("--outline");
  expect(outline).toMatchObject({
    warning: "archived",
    mode: "outline",
    lead: "Intro",
    sections: [expect.objectContaining({ slug: "access-notes" })],
  });
  expect(await read("--section", "access-notes")).toMatchObject({
    warning: "archived",
    body: "# Access notes\nSynthetic section\n",
  });
  expect(await read("--if-none-match", outline.hash.toUpperCase())).toMatchObject({
    notModified: true,
    warning: "archived",
    body: "",
  });
});

it("enforces the capture limit across processes using parent-directory aliases", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "skill-hub-eval-processes-"));
  roots.push(root);
  const file = path.join(root, "capture.jsonl");
  const alias = path.join(root, "alias");
  await symlink(root, alias, "dir");
  const script = `import { appendEvalSearch } from ${JSON.stringify(captureModule)};
    await appendEvalSearch("boundary", []);`;
  const record = (target: string) =>
    exec(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: root,
      env: { ...process.env, SKILL_HUB_EVAL_CAPTURE: target, SKILL_HUB_USAGE_LOG: "" },
    });
  await record(file);
  const { size } = await lstat(file);
  await truncate(file, 32 * 1024 * 1024 - size - 1);
  await writeFile(file, "\n", { flag: "a" });
  const results = await Promise.allSettled([
    record(file),
    record(path.join(alias, "capture.jsonl")),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect((await lstat(file)).size).toBe(32 * 1024 * 1024);
  await expect(lstat(file + ".lock")).rejects.toMatchObject({ code: "ENOENT" });
});
