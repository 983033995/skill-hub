import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendEvalAdoption, appendEvalSearch, clearEvalCapture } from "./eval-capture.js";

let root: string;
let file: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "skill-hub-eval-capture-"));
  file = path.join(root, "private", "capture.jsonl");
  vi.stubEnv("SKILL_HUB_EVAL_CAPTURE", file);
  vi.stubEnv("SKILL_HUB_USAGE_LOG", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

it("does not create a file or directory without explicit opt-in", async () => {
  vi.stubEnv("SKILL_HUB_EVAL_CAPTURE", "");
  expect(await appendEvalSearch("test query", ["alpha"])).toBeUndefined();
  expect(await clearEvalCapture()).toBe(false);
  await expect(stat(path.dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
});

it("stores only the private eval records and clears associations from an earlier file generation", async () => {
  const first = (await appendEvalSearch("test query", ["beta", "alpha"]))!;
  await appendEvalAdoption(first, "alpha", 2);
  const rows = (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(rows).toEqual([
    {
      version: 1,
      type: "search",
      id: expect.any(String),
      query: "test query",
      candidates: ["beta", "alpha"],
    },
    { version: 1, type: "adoption", searchId: rows[0].id, name: "alpha", rank: 2 },
  ]);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(await clearEvalCapture()).toBe(true);
  expect(await readFile(file, "utf8")).toBe("");
  const next = (await appendEvalSearch("new query", ["alpha"]))!;
  await appendEvalAdoption(first, "alpha", 2);
  await appendEvalAdoption(next, "alpha", 1);
  const after = await readFile(file, "utf8");
  expect(after).not.toContain(rows[0].id);
  expect(after.trim().split("\n")).toHaveLength(2);
});

it("rejects relative paths, usage paths and aliases, and refuses to overwrite unrelated files", async () => {
  for (const invalid of [
    "relative.jsonl",
    path.join(root, "capture.txt"),
    path.join(root, "usage.jsonl"),
  ]) {
    vi.stubEnv("SKILL_HUB_EVAL_CAPTURE", invalid);
    await expect(appendEvalSearch("query", [])).rejects.toMatchObject({ code: "E_CONFIG" });
  }

  const usage = path.join(root, "custom.jsonl");
  const alias = path.join(root, "alias");
  await symlink(root, alias);
  vi.stubEnv("SKILL_HUB_USAGE_LOG", usage);
  vi.stubEnv("SKILL_HUB_EVAL_CAPTURE", path.join(alias, "custom.jsonl"));
  await expect(appendEvalSearch("private", [])).rejects.toMatchObject({ code: "E_CONFIG" });
  await expect(stat(usage)).rejects.toMatchObject({ code: "ENOENT" });

  vi.stubEnv("SKILL_HUB_EVAL_CAPTURE", file);
  await mkdir(path.dirname(file));
  await writeFile(file, '{"version":1,"operation":"search"}\n', { mode: 0o600 });
  await expect(appendEvalSearch("private", [])).rejects.toMatchObject({ code: "E_CONFIG" });
  await expect(clearEvalCapture()).rejects.toMatchObject({ code: "E_CONFIG" });
  expect(await readFile(file, "utf8")).not.toContain("private");
});

it("rejects link targets and existing files with unsafe permissions", async () => {
  const external = path.join(root, "external.jsonl");
  await writeFile(external, "untouched\n", { mode: 0o600 });
  await mkdir(path.dirname(file));
  await symlink(external, file);
  await expect(appendEvalSearch("private", [])).rejects.toThrow();
  await expect(clearEvalCapture()).rejects.toThrow();
  await rm(file);
  await link(external, file);
  await expect(appendEvalSearch("private", [])).rejects.toMatchObject({ code: "E_CONFIG" });
  expect(await readFile(external, "utf8")).toBe("untouched\n");
  await rm(file);
  await writeFile(file, "", { mode: 0o644 });
  await expect(appendEvalSearch("private", [])).rejects.toMatchObject({ code: "E_CONFIG" });
});

it("serializes concurrent appends at the 32 MiB boundary", async () => {
  await appendEvalSearch("initial", []);
  const search = {
    version: 1,
    type: "search",
    id: "00000000-0000-4000-8000-000000000000",
    query: "boundary",
    candidates: [],
  };
  const bytes = Buffer.byteLength(JSON.stringify(search) + "\n");
  const initialSize = 32 * 1024 * 1024 - bytes;
  await truncate(file, initialSize - 1);
  await writeFile(file, "\n", { flag: "a" });
  const results = await Promise.allSettled([
    appendEvalSearch("boundary", []),
    appendEvalSearch("boundary", []),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect((await stat(file)).size).toBe(32 * 1024 * 1024);
});
