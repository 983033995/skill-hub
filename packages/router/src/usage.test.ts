import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readUsageReport } from "@skill-hub/core";
import { SkillHubError } from "@skill-hub/shared";
import { observeRead, observeSearch, withUsageScope } from "./usage.js";

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function usageFile() {
  const root = await mkdtemp(path.join(tmpdir(), "skill-hub-router-usage-"));
  roots.push(root);
  const file = path.join(root, "usage.jsonl");
  vi.stubEnv("SKILL_HUB_USAGE_LOG", file);
  return file;
}

function search(...names: string[]) {
  return observeSearch(async () => ({ results: names.map((name) => ({ name })) }));
}

function read(name: string, offset = 0, file = "SKILL.md") {
  return observeRead(name, async () => ({ name, file, offset, body: "private body" }));
}

it("records a 101-result search as one complete usage event", async () => {
  const file = await usageFile();
  const results = Array.from({ length: 101 }, (_, index) => ({ name: `skill-${index}` }));

  const result = await withUsageScope("cli", () => observeSearch(async () => ({ results })));
  const lines = (await readFile(file, "utf8")).trim().split("\n");
  const report = await readUsageReport({ file, now: new Date(Date.now() + 1000) });

  expect(result.results).toEqual(results);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!).candidates).toEqual(results.map((skill) => skill.name));
  expect(report).toMatchObject({ complete: true, searchCalls: 1 });
  expect(report.skills).toHaveLength(101);
  expect(report.skills.every((skill) => skill.appearances === 1)).toBe(true);
});

it("attributes initial reads to the latest matching search in the same origin and log", async () => {
  const file = await usageFile();
  vi.useFakeTimers({ toFake: ["performance"] });
  await withUsageScope("mcp", () => search("alpha"));
  vi.advanceTimersByTime(40);
  await withUsageScope("mcp", () => search("beta", "alpha"));
  vi.advanceTimersByTime(60);
  await withUsageScope("mcp", () => search("unrelated"));
  await withUsageScope("mcp", () => read("alpha"));
  await withUsageScope("web", () => read("alpha"));
  await withUsageScope("mcp", () => read("alpha", 5));
  await expect(
    withUsageScope("mcp", () =>
      observeRead("alpha", async () => {
        throw new SkillHubError({ code: "E_NOT_FOUND", message: "private error details" });
      }),
    ),
  ).rejects.toMatchObject({ code: "E_NOT_FOUND" });
  await withUsageScope("mcp", () => read("alpha", 0, "private.md"));
  await withUsageScope("mcp", () =>
    observeRead("alpha", async () => ({
      name: "alpha",
      file: "SKILL.md",
      offset: 0,
      body: "",
      notModified: true,
    })),
  );

  const raw = await readFile(file, "utf8");
  const events = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events[3]).toMatchObject({ searchRank: 2, searchAgeMs: 60 });
  expect(events[7]).toMatchObject({ kind: "attachment", phase: "initial" });
  expect(events[8]).toMatchObject({
    kind: "body",
    phase: "revalidate",
    content: { estimatedTokens: 0 },
  });
  for (const event of events.slice(4)) {
    expect(event).not.toHaveProperty("searchRank");
    expect(event).not.toHaveProperty("searchAgeMs");
  }
  expect(raw).not.toMatch(/private body|private\.md|private error details/);

  const other = await usageFile();
  await withUsageScope("mcp", () => read("alpha"));
  expect(JSON.parse((await readFile(other, "utf8")).trim())).not.toHaveProperty("searchRank");
});

it("enforces the ten-minute window and keeps only the last 32 searches per origin", async () => {
  const file = await usageFile();
  vi.useFakeTimers({ toFake: ["performance"] });
  await search("evicted");
  await search("oldest-kept");
  for (let i = 0; i < 31; i++) await search(`other-${i}`);
  await withUsageScope("web", () => search("web-only"));
  vi.advanceTimersByTime(600000);
  await read("oldest-kept");
  await read("evicted");
  vi.advanceTimersByTime(1);
  await read("oldest-kept");

  const events = (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const [boundary, evicted, expired] = events.slice(-3);
  expect(boundary).toMatchObject({ searchRank: 1, searchAgeMs: 600000 });
  expect(evicted).not.toHaveProperty("searchRank");
  expect(expired).not.toHaveProperty("searchRank");
});

it("ignores disabled and failed searches; a pending search cannot match an already completed read", async () => {
  const file = await usageFile();
  await withUsageScope("cli", () => search("alpha"), false);
  await expect(
    withUsageScope("cli", () =>
      observeSearch(async () => {
        throw new SkillHubError({ code: "E_INDEX", message: "search failed" });
      }),
    ),
  ).rejects.toMatchObject({ code: "E_INDEX" });
  let finishSearch!: (value: { results: Array<{ name: string }> }) => void;
  const result = new Promise<{ results: Array<{ name: string }> }>((resolve) => {
    finishSearch = resolve;
  });
  const pending = withUsageScope("cli", () => observeSearch(() => result));
  try {
    await withUsageScope("cli", () => read("alpha"));
  } finally {
    finishSearch({ results: [{ name: "alpha" }] });
    await pending;
  }
  await withUsageScope("cli", () => read("alpha"));

  expect(await readUsageReport({ file })).toMatchObject({
    complete: true,
    searchCalls: 2,
    errors: 1,
    adoption: { top1: 1, top3: 1, matchedReads: 1, directReads: 1, notFound: 0 },
  });
});

it("captures query and eligible adoption independently without copying either to usage", async () => {
  const usage = await usageFile();
  const capture = path.join(path.dirname(usage), "capture.jsonl");
  vi.stubEnv("SKILL_HUB_EVAL_CAPTURE", capture);
  const query = "synthetic private query";
  const lookup = () =>
    observeSearch(async () => ({ results: [{ name: "beta" }, { name: "alpha" }] }), query);

  await withUsageScope("mcp", lookup, false);
  await expect(readFile(capture)).rejects.toMatchObject({ code: "ENOENT" });
  await withUsageScope("mcp", lookup);
  await withUsageScope("cli", () => read("alpha"));
  await withUsageScope("mcp", () => read("alpha", 1));
  await withUsageScope("mcp", () => read("alpha", 0, "attachments/a.md"));
  await withUsageScope("mcp", () =>
    observeRead("alpha", async () => ({
      name: "alpha",
      file: "SKILL.md",
      offset: 0,
      body: "",
      notModified: true,
    })),
  );
  await withUsageScope("mcp", () => read("alpha"));
  const raw = await readFile(capture, "utf8");
  const lines = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(lines).toEqual([
    expect.objectContaining({ type: "search", query, candidates: ["beta", "alpha"] }),
    expect.objectContaining({ type: "adoption", searchId: lines[0].id, name: "alpha", rank: 2 }),
  ]);
  expect(raw).not.toMatch(/private body|attachments|mcp/);
  const usageRaw = await readFile(usage, "utf8");
  expect(usageRaw).not.toContain(query);
  expect(usageRaw).not.toContain(lines[0].id);

  vi.stubEnv("SKILL_HUB_USAGE_LOG", "");
  await withUsageScope("mcp", lookup);
  await withUsageScope("mcp", () => read("alpha"));
  expect((await readFile(capture, "utf8")).trim().split("\n")).toHaveLength(4);
  expect(await readFile(usage, "utf8")).toBe(usageRaw);
});

it("degrades without revealing query or capture path if the target is a symlink", async () => {
  const usage = await usageFile();
  const capture = path.join(path.dirname(usage), "blocked-capture.jsonl");
  const external = path.join(path.dirname(usage), "existing.jsonl");
  await writeFile(external, "private fixture\n", { mode: 0o600 });
  await symlink(external, capture);
  vi.stubEnv("SKILL_HUB_EVAL_CAPTURE", capture);
  const warning = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const result = { results: [{ name: "alpha" }] };
    expect(await observeSearch(async () => result, "sensitive search fixture")).toBe(result);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("E_EVAL_CAPTURE_WRITE"));
    expect(JSON.stringify(warning.mock.calls)).not.toMatch(
      /blocked-capture|sensitive search fixture/,
    );
    expect(await readFile(external, "utf8")).toBe("private fixture\n");
    expect(await readUsageReport({ file: usage })).toMatchObject({
      searchCalls: 1,
      complete: true,
    });
  } finally {
    warning.mockRestore();
  }
});
