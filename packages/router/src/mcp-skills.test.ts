import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildCatalog,
  estimateContext,
  parseSkillMd,
  sha256Content,
  writeCatalog,
} from "@skill-hub/core";
import { hubLayout, type HubConfig } from "@skill-hub/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMcpSkillSource } from "./mcp-skills.js";

let root: string;
let layout: ReturnType<typeof hubLayout>;
let config: HubConfig;
const uri = (name: string, file = "SKILL.md") => `skill://${name}/${file}`;
const bytesLimit = 16 * 1024 * 1024;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "hub-mcp-source-"));
  layout = hubLayout(root);
  await mkdir(layout.skills);
  vi.stubEnv("SKILL_HUB_HOME", root);
  vi.stubEnv("SKILL_HUB_PROFILES_DIR", path.join(root, "profiles"));
  vi.stubEnv("SKILL_HUB_USAGE_LOG", path.join(root, "usage.jsonl"));
  config = {
    version: 1,
    canonical_dir: layout.skills,
    index_dir: layout.index,
    backup_dir: layout.backups,
    agents: [],
    router: { top_k: 5, engine: "bm25" },
    sync: { mode: "symlink", conflict: "report", require_backup: true },
    privacy: { telemetry: false },
  };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function fixture(name: string, declaredName = name) {
  const dir = path.join(layout.skills, name);
  await mkdir(dir);
  await writeFile(
    path.join(dir, "SKILL.md"),
    `\uFEFF---\r\nname: ${declaredName}\r\ndescription: Use when testing fixtures\r\nfuture_field: { "count": 2, "enabled": false }\r\n---\r\nBody.\r\n`,
  );
  return dir;
}

it("shares exact eligibility without limiting it to the curated list or recording usage", async () => {
  await fixture("listed");
  const hidden = await fixture("hidden");
  const archived = await fixture("archived");
  await fixture("wrong-dir", "other-name");
  const invalid = await fixture("invalid-metadata");
  await writeFile(
    path.join(invalid, "SKILL.md"),
    "---\nname: invalid-metadata\ndescription: Fixture\nmetadata: { count: 2 }\n---\n",
  );
  const catalog = buildCatalog([
    await parseSkillMd(path.join(archived, "SKILL.md"), {
      provenance: { status: "archived" },
    }),
  ]);
  await writeCatalog(layout.catalog, catalog);
  const binary = Buffer.from([0xff, 0, 0xfe]);
  const note = "\uFEFF第一行\r\nsecond\n";
  await writeFile(path.join(hidden, "bytes.bin"), binary);
  await writeFile(path.join(hidden, "空 格.txt"), note);
  const source = createMcpSkillSource({
    ...config,
    mcp_skills: { include: ["wrong-dir", "archived", "invalid-metadata", "listed"], max_list: 1 },
  });
  expect((await source.list({})).skills.map((skill) => skill.uri)).toEqual([uri("listed")]);
  expect((await source.listResources()).map((resource) => resource.uri)).toEqual([uri("listed")]);
  const entry = (await source.get(uri("hidden")))!;
  expect(entry.frontmatter).toEqual({
    name: "hidden",
    description: "Use when testing fixtures",
    future_field: { count: 2, enabled: false },
  });
  expect(entry.resources).toHaveLength(3);
  for (const resource of entry.resources) {
    const served = (await source.read(resource.uri))!;
    const bytes = "bytes" in served ? Buffer.from(served.bytes) : Buffer.from(served.text);
    expect(resource).toMatchObject({ size: bytes.length, digest: sha256Content(bytes) });
  }
  expect(await source.read(uri("hidden", "bytes.bin"))).toEqual({
    bytes: binary,
    mimeType: "application/octet-stream",
  });
  expect(await source.read(uri("hidden", encodeURIComponent("空 格.txt")))).toMatchObject({
    text: note,
  });
  await expect(readFile(path.join(root, "usage.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
  catalog.skills.archived!.provenance!.status = "active";
  await writeCatalog(layout.catalog, catalog);
  expect(await source.get(uri("archived"))).toBeDefined();
  catalog.skills.archived!.provenance!.status = "archived";
  await writeCatalog(layout.catalog, catalog);
  for (const name of ["archived", "wrong-dir", "invalid-metadata"]) {
    await expect(source.get(uri(name))).resolves.toBeUndefined();
    await expect(source.read(uri(name))).resolves.toBeUndefined();
    await expect(source.readDirectory(`skill://${name}`, {})).resolves.toBeUndefined();
  }
});

it("keeps the 512-file and 16 MiB boundaries inclusive across all methods and excludes overflow per skill", async () => {
  const files = await fixture("files");
  const large = await fixture("large");
  await mkdir(path.join(files, "empty"));
  await Promise.all(
    Array.from({ length: 511 }, (_, i) => writeFile(path.join(files, `proof-${i}.txt`), "")),
  );
  const manifest = await readFile(path.join(large, "SKILL.md"));
  const blob = path.join(large, "large.bin");
  await writeFile(blob, Buffer.from([0xff]));
  await truncate(blob, bytesLimit - manifest.length);
  const source = createMcpSkillSource({ ...config, mcp_skills: { include: ["files", "large"] } });
  const { skills } = await source.list({});
  expect(skills.map(({ resources }) => resources.length)).toEqual([512, 2]);
  expect(skills[1]!.resources.reduce((sum, item) => sum + item.size, 0)).toBe(bytesLimit);
  const largeRead = await source.read(uri("large", "large.bin"));
  expect(
    largeRead &&
      "bytes" in largeRead && {
        uri: uri("large", "large.bin"),
        digest: sha256Content(largeRead.bytes),
        size: largeRead.bytes.length,
      },
  ).toEqual(skills[1]!.resources.find(({ uri: address }) => address === uri("large", "large.bin")));
  expect((await source.get(uri("files")))?.resources).toHaveLength(512);
  expect(await source.readDirectory("skill://files/empty", {})).toEqual({ resources: [] });
  const addresses = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = (await source.readDirectory("skill://files", { cursor }))!;
    for (const resource of page.resources) addresses.add(resource.uri);
    if (cursor) await expect(source.readDirectory("skill://large", { cursor })).rejects.toThrow();
    cursor = page.nextCursor;
  } while (cursor);
  expect(addresses.size).toBe(513);
  await writeFile(path.join(files, "overflow.txt"), "");
  expect((await source.list({})).skills.map((entry) => entry.uri)).toEqual([uri("large")]);
  await truncate(blob, bytesLimit - manifest.length + 1);
  expect((await source.list({})).skills).toEqual([]);
  for (const name of ["files", "large"]) {
    await expect(source.get(uri(name))).resolves.toBeUndefined();
    await expect(source.read(uri(name))).resolves.toBeUndefined();
    await expect(source.readDirectory(`skill://${name}`, {})).resolves.toBeUndefined();
  }
}, 20_000);

it("chooses include, then the profile, then the previous 30 days of usage without filling from the catalog", async () => {
  const names = Array.from({ length: 23 }, (_, i) => `fixture-${String(i).padStart(2, "0")}`);
  for (const name of names) await fixture(name);
  const profile = path.join(root, "profiles", "mcp-skills.yaml");
  await mkdir(path.dirname(profile));
  await writeFile(profile, "name: mcp-skills\ninclude_name_globs:\n  - fixture-22\n");
  const cursorSource = createMcpSkillSource({
    ...config,
    mcp_skills: { include: names, max_list: 13 },
  });
  const first = await cursorSource.list({});
  expect(first.nextCursor).toBeDefined();
  const second = await cursorSource.list({ cursor: first.nextCursor });
  expect([...first.skills, ...second.skills].map((entry) => entry.frontmatter.name)).toEqual(
    names.slice(0, 13),
  );
  expect(second.nextCursor).toBeUndefined();
  const source = createMcpSkillSource({ ...config, mcp_skills: { max_list: 30 } });
  expect((await source.list({})).skills.map((skill) => skill.frontmatter.name)).toEqual([
    "fixture-22",
  ]);
  await rm(profile);
  expect((await source.list({})).skills).toEqual([]);
  const log = path.join(root, "usage.jsonl");
  const record = (name: string, at: string, origin: "mcp" | "cli" = "mcp") =>
    JSON.stringify({
      version: 1,
      at,
      origin,
      operation: "read",
      success: true,
      name,
      kind: "body",
      phase: "initial",
      content: estimateContext("fixture"),
    }) + "\n";
  const now = new Date().toISOString();
  await writeFile(
    log,
    names
      .slice(0, 22)
      .map((name) => record(name, now))
      .join(""),
  );
  await appendFile(
    log,
    record("fixture-21", now, "cli") +
      record("fixture-22", new Date(Date.now() - 31 * 86400000).toISOString()),
  );
  const listed = (await source.listResources()).map((resource) => resource.name);
  expect(listed).toEqual(["fixture-21", ...names.slice(0, 19)]);
  expect(
    (await createMcpSkillSource({ ...config, mcp_skills: { include: [] } }).list({})).skills,
  ).toEqual([]);
});

it("rejects outside, linked and non-canonical URI paths at every entry point", async () => {
  const safe = await fixture("safe");
  const linked = await fixture("linked");
  await writeFile(path.join(root, "private.txt"), "private outside canonical");
  await symlink(path.join(root, "private.txt"), path.join(linked, "escape.txt"));
  await symlink(root, path.join(layout.skills, "projection"));
  await writeFile(path.join(safe, "valid.txt"), "safe");
  await mkdir(path.join(safe, "..notes"));
  await writeFile(path.join(safe, "..notes", "ok.txt"), "safe dot prefix");
  const source = createMcpSkillSource({
    ...config,
    mcp_skills: { include: ["safe", "linked", "projection"] },
  });
  expect((await source.list({})).skills.map((entry) => entry.uri)).toEqual([uri("safe")]);
  await expect(source.read(uri("safe", "..notes/ok.txt"))).resolves.toMatchObject({
    text: "safe dot prefix",
  });
  for (const target of [
    uri("linked", "escape.txt"),
    uri("safe", "../safe/valid.txt"),
    uri("safe", "%2e%2e/safe/valid.txt"),
    uri("safe", "%2fvalid.txt"),
    uri("safe", "valid.txt?x"),
    uri("safe", "valid.txt#x"),
    "skill://safe@localhost/valid.txt",
    "file:///private.txt",
  ])
    await expect(source.read(target)).resolves.toBeUndefined();
  await expect(source.get(uri("linked"))).resolves.toBeUndefined();
  await expect(source.readDirectory("skill://linked", {})).resolves.toBeUndefined();
});
