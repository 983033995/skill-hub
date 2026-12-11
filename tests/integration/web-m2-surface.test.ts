import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  appendUsage,
  buildCatalog,
  estimateContext,
  hashSkillTree,
  scanSkills,
  writeCatalog,
} from "@skill-hub/core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

let home: string;
let file: string;
let base: string;
let server: Server | undefined;

beforeAll(async () => {
  home = await mkdtemp(path.join(tmpdir(), "hub-web-m2-"));
  file = path.join(home, "usage.jsonl");
  vi.stubEnv("SKILL_HUB_HOME", home);
  vi.stubEnv("SKILL_HUB_CONFIG", "");
  vi.stubEnv("SKILL_HUB_USAGE_LOG", file);
  vi.stubEnv("SKILL_HUB_WEB_NO_START", "1");
  const skills = path.join(home, "skills");
  for (const name of ["active-skill", "archived-skill", "quiet-skill"]) {
    const dir = path.join(skills, name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: Sample ${name}\n---\n[missing](missing.md)\n`,
    );
  }
  const catalog = buildCatalog(await scanSkills(skills));
  const archived = catalog.skills["archived-skill"]!;
  archived.provenance = { scope: "user", sourceType: "local", status: "archived" };
  await writeCatalog(path.join(home, "catalog.json"), catalog);
  await writeFile(
    path.join(skills, "active-skill", "SKILL.md"),
    "---\nname: other-name\ndescription: Sample active-skill\n---\n[missing](missing.md)\n",
  );
  const unregistered = path.join(skills, "bad-manifest");
  await mkdir(unregistered);
  await writeFile(path.join(unregistered, "SKILL.md"), "---\nname: bad-manifest\n---\nBody\n");
  // A vanished manifest is a diagnostic, and its filesystem error may contain an absolute path.
  await rm(path.join(skills, "quiet-skill", "SKILL.md"));
  const copy = path.join(home, "agent", "active-skill");
  await mkdir(copy, { recursive: true });
  await writeFile(
    path.join(copy, "SKILL.md"),
    "---\nname: active-skill\ndescription: Native copy\n---\nlocal",
  );
  await writeFile(
    path.join(home, "config.yaml"),
    `version: 1\ncanonical_dir: ${skills}\nindex_dir: ${home}/index\nbackup_dir: ${home}/backups\nagents:\n  - id: test\n    enabled: true\n    skills_dir: ${home}/agent\n`,
  );
  const at = new Date(Date.now() - 1000).toISOString();
  for (const searchRank of [1, 3, undefined]) {
    await appendUsage(file, {
      version: 1,
      at,
      origin: "mcp",
      operation: "read",
      success: true,
      name: "active-skill",
      kind: "body",
      phase: "initial",
      content: estimateContext("sample"),
      ...(searchRank ? { searchRank, searchAgeMs: 1 } : {}),
    });
  }
  await appendUsage(file, {
    version: 1,
    at,
    origin: "mcp",
    operation: "read",
    success: false,
    name: "missing-skill",
    errorCode: "E_NOT_FOUND",
  });
  const { createWebServer } = await import("../../apps/web/src/index.js");
  const web = createWebServer();
  server = web;
  await new Promise<void>((resolve, reject) => {
    web.once("error", reject);
    web.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${(web.address() as { port: number }).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  vi.unstubAllEnvs();
  if (home) await rm(home, { recursive: true, force: true });
});

async function get(endpoint: string) {
  const response = await fetch(base + endpoint);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}

it("returns lint findings by exact name and exposes diagnostics without internal paths", async () => {
  const report = await get("/api/lint");
  expect(report).toMatchObject({ complete: false, summary: { error: 3, warning: 4 } });
  expect(await get("/api/lint?name=bad-manifest")).toMatchObject({
    complete: true,
    items: [{ name: "bad-manifest", findings: [{ code: "L002", severity: "error" }] }],
  });
  expect(JSON.stringify(report)).not.toContain(home);
  expect(await get("/api/lint?name=archived-skill")).toMatchObject({
    complete: true,
    items: [
      {
        name: "archived-skill",
        findings: [{ code: "L003" }, { code: "L005", target: "missing.md", line: 1 }],
      },
    ],
  });
  expect((await fetch(base + "/api/lint?name=absent")).status).toBe(404);
  expect((await fetch(base + "/api/lint?path=/private/catalog.json")).status).toBe(400);
});

it("filters archived skills before pagination and retains their status in the library", async () => {
  expect(await get("/api/skills?limit=1&offset=1")).toMatchObject({
    total: 2,
    nextOffset: null,
    skills: [{ name: "quiet-skill" }],
  });
  expect(await get("/api/skills?includeArchived=1&query=archived")).toMatchObject({
    total: 1,
    skills: [{ name: "archived-skill", provenance: { status: "archived" } }],
  });
  expect(await get("/api/skills/archived-skill")).toMatchObject({
    name: "archived-skill",
    provenance: { status: "archived" },
  });
  expect(await get("/api/usage-overview?origin=mcp&limit=1")).toMatchObject({
    catalogTotal: 2,
    adoption: { top1: 1, top3: 2, matchedReads: 2, directReads: 1, notFound: 1 },
  });
  expect(await get("/api/usage-overview?origin=cli&includeArchived=1&q=archived")).toMatchObject({
    catalogTotal: 3,
    items: [{ name: "archived-skill" }],
    adoption: { top1: 0, top3: 0, matchedReads: 0, directReads: 0, notFound: 0 },
  });
  for (const endpoint of ["/api/skills", "/api/usage-overview"])
    expect((await fetch(base + endpoint + "?includeArchived=true")).status).toBe(400);
});

it("returns the read-only stale report and preserves unknown when the log is missing", async () => {
  const before = await hashSkillTree(home);
  const stale = await get("/api/stale?days=7");
  expect(stale).toMatchObject({
    days: 7,
    usage: { status: "known", reason: null },
    neverRead: { status: "known", items: [{ name: "quiet-skill", initialBodyReads: 0 }] },
    rarelyRead: { status: "known", items: [{ name: "quiet-skill", initialBodyReads: 0 }] },
    nativeCopies: [{ name: "active-skill", agentId: "test" }],
    lintErrors: [{ name: "active-skill" }, { name: "quiet-skill" }],
  });
  expect(JSON.stringify(stale)).not.toContain(home);
  expect(await hashSkillTree(home)).toBe(before);
  expect((await fetch(base + "/api/stale?days=0")).status).toBe(400);
  expect((await fetch(base + "/api/stale?file=/private/usage.jsonl")).status).toBe(400);
  vi.stubEnv("SKILL_HUB_USAGE_LOG", path.join(home, "missing.jsonl"));
  try {
    expect(await get("/api/usage-overview")).toMatchObject({
      usage: { exists: false },
      adoption: null,
    });
    expect(await get("/api/stale")).toMatchObject({
      days: 42,
      usage: { status: "unknown", reason: "missing" },
      neverRead: { status: "unknown", items: null },
      rarelyRead: { status: "unknown", items: null },
    });
  } finally {
    vi.stubEnv("SKILL_HUB_USAGE_LOG", file);
  }
});

it("keeps malformed usage records distinct from a known zero", async () => {
  const corrupt = path.join(home, "corrupt.jsonl");
  await writeFile(corrupt, "not a usage event\n");
  vi.stubEnv("SKILL_HUB_USAGE_LOG", corrupt);
  try {
    expect(await get("/api/usage-overview")).toMatchObject({
      usage: { exists: true, complete: false, issueCount: 1 },
      adoption: null,
    });
    expect(await get("/api/stale")).toMatchObject({
      usage: { status: "unknown", reason: "incomplete" },
      neverRead: { status: "unknown", items: null },
    });
  } finally {
    vi.stubEnv("SKILL_HUB_USAGE_LOG", file);
  }
});

it("serves the SPA and rejects non-GET methods on both API and static resources", async () => {
  for (const [endpoint, mime, marker] of [
    ["/", "text/html", 'src="/app.js"'],
    ["/app.js", "text/javascript", "/api/stale"],
    ["/styles.css", "text/css", ".adoption-metrics"],
  ]) {
    const response = await fetch(base + endpoint);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(mime);
    expect(await response.text()).toContain(marker);
  }
  const before = await hashSkillTree(home);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"])
    for (const endpoint of ["/api/lint", "/api/stale", "/api/skills", "/api/usage-overview", "/"])
      expect((await fetch(base + endpoint, { method })).status).toBe(405);
  expect(await hashSkillTree(home)).toBe(before);
});
