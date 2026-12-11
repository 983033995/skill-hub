import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { buildCatalog, parseSkillMd, writeCatalog } from "@skill-hub/core";
import { afterAll, beforeAll, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const key = "io.modelcontextprotocol/";
const clientInfo = { name: "skills-conformance", version: "1" };
const modern = "2026-07-28";
const envelope = {
  [key + "protocolVersion"]: modern,
  [key + "clientInfo"]: clientInfo,
  [key + "clientCapabilities"]: {},
};
const fallbackRevision = "2025-11-25";
const legacy = ["2024-11-05", "2025-06-18", fallbackRevision];
// SHA-256 over the full ordered tool definitions from ADR 0017's v1 baseline,
// with object keys sorted recursively (names, descriptions, and every schema field).
const toolSchema = {
  full: "a9e3e52aa9f66fc12e03dc876b3f47152791b6c184a61330b3cd31c0573f6185",
  runtime: "6cc98bcd68b9f31d6c483148a4f96cc8cd809652b4945457d347dadda24df129",
};
const dirUri = "skill://unlisted/references";
const binary = Buffer.from([0, 255, 9]);
const body = (name: string) =>
  `\uFEFF---\r\nname: ${name}\r\ndescription: "Use when testing stdio"\r\nmetadata: {source: test}\r\nfuture_field: {"count": 2}\r\n---\r\n正文\r\n`;
const cache = { resultType: "complete", ttlMs: 300_000, cacheScope: "public" };
const extensionMethods = [
  ["skills/list", {}],
  ["skills/get", { uri: "skill://unlisted/SKILL.md" }],
  ["resources/list", {}],
  ["resources/read", { uri: "skill://unlisted/SKILL.md" }],
  ["resources/directory/read", { uri: dirUri }],
] as const;
let home: string;
let defaultConfig: string;
let enabledConfig: string;

beforeAll(async () => {
  home = await mkdtemp(path.join(tmpdir(), "hub-skills-wire-"));
  const skills = path.join(home, "skills");
  for (const name of ["listed", "unlisted", "archived"]) {
    const dir = path.join(skills, name);
    await mkdir(path.join(dir, "references"), { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), body(name));
  }
  const references = path.join(skills, "unlisted", "references");
  await writeFile(path.join(references, "proof.bin"), binary);
  await writeFile(path.join(references, "with space.txt"), "\uFEFFPass\r\n");
  await Promise.all(
    Array.from({ length: 100 }, (_, i) => writeFile(path.join(references, `f-${i}.txt`), "")),
  );
  const metas = await Promise.all(
    ["listed", "unlisted", "archived"].map((name) =>
      parseSkillMd(path.join(skills, name, "SKILL.md"), {
        provenance: { status: name === "archived" ? "archived" : "active" },
      }),
    ),
  );
  await writeCatalog(path.join(home, "catalog.json"), buildCatalog(metas));
  defaultConfig = path.join(home, "config-default.yaml");
  enabledConfig = path.join(home, "config-enabled.yaml");
  for (const [file, enabled] of [
    [defaultConfig, ""],
    [enabledConfig, "  enabled: true\n"],
  ]) {
    await writeFile(
      file!,
      `canonical_dir: ${skills}\nmcp_skills:\n${enabled}  include: [listed]\n`,
    );
  }
});

afterAll(async () => rm(home, { recursive: true, force: true }));

function environment(mode: string, skills?: string, enabled?: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SKILL_HUB_HOME: home,
    SKILL_HUB_CONFIG: enabled ? enabledConfig : defaultConfig,
    SKILL_HUB_MCP_MODE: mode,
    SKILL_HUB_USAGE_LOG: "",
    SKILL_HUB_EVAL_CAPTURE: "",
  };
  delete env.SKILL_HUB_MCP_NO_START;
  delete env.SKILL_HUB_MCP_FORCE_START;
  delete env.SKILL_HUB_MCP_SKILLS;
  if (skills !== undefined) env.SKILL_HUB_MCP_SKILLS = skills;
  return env;
}

interface Reply {
  jsonrpc: string;
  id: number;
  error?: { code: number; message: string };
  result?: unknown;
}

function result<T>(reply: Reply): T {
  expect(reply.error).toBeUndefined();
  return reply.result as T;
}

async function wire(
  env: NodeJS.ProcessEnv,
  run: (
    request: (method: string, params?: object) => Promise<Reply>,
    notify: (method: string) => void,
  ) => Promise<void>,
) {
  const child = spawn(process.execPath, [bin], { env, timeout: 8_000, stdio: "pipe" });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const next = lines[Symbol.asyncIterator]();
  let stdout = "";
  let stderr = "";
  let id = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk;
  });
  const send = (message: object) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  try {
    await run(
      async (method, params) => {
        const requestId = ++id;
        send({ id: requestId, method, params });
        const line = await next.next();
        if (line.done) throw new Error(`MCP closed before ${method}: ${stderr}`);
        const reply = JSON.parse(line.value) as Reply;
        expect(reply).toMatchObject({ jsonrpc: "2.0", id: requestId });
        return reply;
      },
      (method) => {
        send({ method });
      },
    );
  } finally {
    child.stdin.end();
    const status = await closed;
    lines.close();
    expect(status).toEqual([0, null]);
    expect(stdout.trimEnd().split("\n")).toHaveLength(id);
  }
}

const initialize = (protocolVersion: string) => ({ protocolVersion, clientInfo, capabilities: {} });
const stableHash = (value: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_key, item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? Object.fromEntries(
              Object.keys(item)
                .sort()
                .map((name) => [name, item[name]]),
            )
          : item,
      ),
    )
    .digest("hex");

it.each(
  (["full", "runtime"] as const).flatMap((mode) =>
    [...legacy, modern].map((revision) => ({ mode, revision })),
  ),
)("preserves $mode tool schema and results on $revision", async ({ mode, revision }) => {
  await wire(environment(mode, "on", true), async (request, notify) => {
    const isModern = revision === modern;
    const call = (method: string, params = {}) =>
      request(method, isModern ? { ...params, _meta: envelope } : params);
    const handshake = result<{ instructions: string; capabilities: object }>(
      await (isModern ? call("server/discover") : request("initialize", initialize(revision))),
    );
    expect(handshake.instructions).toContain(mode === "full" ? "skill_fetch" : "skill_read");
    expect(handshake.capabilities).toEqual(
      isModern
        ? {
            tools: {},
            resources: {},
            extensions: { [key + "skills"]: { directoryRead: true } },
          }
        : { tools: {} },
    );
    expect(handshake).toMatchObject(
      isModern ? { supportedVersions: [modern] } : { protocolVersion: revision },
    );
    if (!isModern) notify("notifications/initialized");
    const { tools } = result<{ tools: object[] }>(await call("tools/list"));
    expect(tools).toHaveLength(mode === "full" ? 11 : 3);
    expect(stableHash(tools)).toBe(toolSchema[mode]);
    const invoke = async (name: string, args: object) =>
      result<{
        content: [{ type: string; text: string }];
        isError: boolean;
        resultType?: string;
        _meta?: Record<string, unknown>;
      }>(await call("tools/call", { name, arguments: args }));
    const first = await invoke("skill_read", { name: "listed", max_chars: 60 });
    expect(first.isError).toBe(false);
    expect(first.content[0].type).toBe("text");
    const partial = JSON.parse(first.content[0].text);
    expect(partial.nextOffset).toBe(60);
    const tail = await invoke("skill_read", { name: "listed", offset: partial.nextOffset });
    const remainder = JSON.parse(tail.content[0].text);
    expect(partial.body + remainder.body).toBe(body("listed"));
    expect(remainder.hash).toBe(
      `sha256:${createHash("sha256").update(body("listed")).digest("hex")}`,
    );
    const invalid = await invoke("skill_read", { name: 42 });
    expect(invalid.isError).toBe(true);
    expect(JSON.parse(invalid.content[0].text)).toMatchObject({ ok: false, code: "E_CONFIG" });
    expect((await invoke("unsupported", {})).isError).toBe(true);
    expect((await invoke("skill_fetch", { name: "listed" })).isError).toBe(mode === "runtime");
    if (isModern) {
      expect(first.resultType).toBe("complete");
      expect(first._meta?.[key + "serverInfo"]).toMatchObject({ name: "skill-hub" });
      expect((await request("initialize", initialize(fallbackRevision))).error?.code).toBe(-32022);
      expect((await request("tools/list")).error?.code).toBe(-32602);
      expect((await call("tools/list")).error).toBeUndefined();
    } else {
      expect(Object.keys(first).sort()).toEqual(["content", "isError"]);
      expect((await request("server/discover")).error?.code).toBe(-32601);
      for (const [method, params] of extensionMethods)
        expect((await call(method, params)).error?.code).toBe(-32601);
    }
  });
});

it.each([
  { flag: undefined, enabled: false, mounted: false },
  { flag: "off", enabled: true, mounted: false },
  { flag: undefined, enabled: true, mounted: true },
  { flag: "on", enabled: false, mounted: true },
])("applies modern flag $flag over enabled=$enabled", async ({ flag, enabled, mounted }) => {
  await wire(environment("runtime", flag, enabled), async (request) => {
    const call = (method: string, params = {}) => request(method, { ...params, _meta: envelope });
    const handshake = result<{ capabilities: { extensions?: Record<string, unknown> } }>(
      await call("server/discover"),
    );
    expect(handshake.capabilities.extensions?.[key + "skills"]).toEqual(
      mounted ? { directoryRead: true } : undefined,
    );
    for (const [method, params] of extensionMethods) {
      const reply = await call(method, params);
      if (mounted) expect(reply.error).toBeUndefined();
      else expect(reply.error?.code).toBe(-32601);
    }
  });
});

it("serves verifiable raw bytes and complete directory pages for a nonlisted skill", async () => {
  await wire(environment("runtime", "on"), async (request) => {
    const call = (method: string, params = {}) => request(method, { ...params, _meta: envelope });
    result(await call("server/discover"));
    type Entry = {
      uri: string;
      frontmatter: Record<string, unknown>;
      resources: { uri: string; size: number; digest: string }[];
    };
    const listing = result<{ skills: Entry[] }>(await call("skills/list"));
    expect(listing).toMatchObject(cache);
    expect(listing.skills.map(({ uri }) => uri)).toEqual(["skill://listed/SKILL.md"]);
    const resources = result<{ resources: { uri: string }[] }>(await call("resources/list"));
    expect(resources.resources.map(({ uri }) => uri)).toEqual(["skill://listed/SKILL.md"]);
    const get = result<{ skill: Entry }>(
      await call("skills/get", { uri: "skill://unlisted/SKILL.md" }),
    );
    expect(get).toMatchObject(cache);
    expect(get.skill.frontmatter).toEqual({
      name: "unlisted",
      description: "Use when testing stdio",
      metadata: { source: "test" },
      future_field: { count: 2 },
    });
    expect(get.skill.resources).toHaveLength(103);
    for (const target of [
      "skill://unlisted/SKILL.md",
      dirUri + "/proof.bin",
      dirUri + "/with%20space.txt",
    ]) {
      const read = result<{
        contents: [{ uri: string; text?: string; blob?: string; mimeType: string }];
      }>(await call("resources/read", { uri: target }));
      expect(read).toMatchObject(cache);
      const content = read.contents[0];
      expect(content.uri).toBe(target);
      const received = content.blob
        ? Buffer.from(content.blob, "base64")
        : Buffer.from(content.text!);
      const expected = target.endsWith(".bin")
        ? binary
        : Buffer.from(target.endsWith(".md") ? body("unlisted") : "\uFEFFPass\r\n");
      expect(received).toEqual(expected);
      expect(get.skill.resources.find(({ uri }) => uri === target)).toEqual({
        uri: target,
        size: received.length,
        digest: `sha256:${createHash("sha256").update(received).digest("hex")}`,
      });
    }
    const dir = (cursor?: string) => call("resources/directory/read", { uri: dirUri, cursor });
    const first = result<{ nextCursor: string; resources: { uri: string }[] }>(await dir());
    expect(first).toMatchObject(cache);
    expect(first.resources).toHaveLength(100);
    const second = result<{ nextCursor?: string; resources: { uri: string }[] }>(
      await dir(first.nextCursor),
    );
    expect(second.nextCursor).toBeUndefined();
    expect(new Set([...first.resources, ...second.resources].map(({ uri }) => uri)).size).toBe(102);
    expect((await dir("invalid")).error?.code).toBe(-32602);
    expect((await call("skills/list", { cursor: first.nextCursor })).error?.code).toBe(-32602);
    for (const uri of [
      "skill://archived/SKILL.md",
      dirUri + "/../SKILL.md",
      dirUri + "/%2e%2e/SKILL.md",
      dirUri + "/missing",
    ]) {
      expect((await call("resources/read", { uri })).error?.code).toBe(-32602);
      expect((await call("skills/get", { uri })).error?.code).toBe(-32602);
      expect((await call("resources/directory/read", { uri })).error?.code).toBe(-32602);
    }
    expect((await call("resources/directory/read", { uri: "skill://archived" })).error?.code).toBe(
      -32602,
    );
  });
}, 10_000);

it("does not pin a modern probe; validates malformed envelopes before falling back to legacy", async () => {
  await wire(environment("runtime", "on"), async (request, notify) => {
    expect(
      (await request("server/discover", { _meta: { [key + "protocolVersion"]: modern } })).error
        ?.code,
    ).toBe(-32602);
    expect(
      (
        await request("server/discover", {
          _meta: { ...envelope, [key + "protocolVersion"]: "2099-01-01" },
        })
      ).error?.code,
    ).toBe(-32022);
    expect((await request("server/discover", { _meta: envelope })).error).toBeUndefined();
    expect(result(await request("initialize", initialize("2099-01-01")))).toMatchObject({
      capabilities: { tools: {} },
      protocolVersion: fallbackRevision,
    });
    notify("notifications/initialized");
    for (const [method, params] of extensionMethods)
      expect((await request(method, params)).error?.code).toBe(-32601);
  });
});

it.each([
  ["invalid", "off", "SKILL_HUB_MCP_MODE"],
  ["full", "", "SKILL_HUB_MCP_SKILLS"],
  ["runtime", "invalid", "SKILL_HUB_MCP_SKILLS"],
])("rejects invalid startup mode=%s flag=%s before stdin is used", async (mode, flag, variable) => {
  const child = spawn(process.execPath, [bin], {
    env: environment(mode, flag),
    timeout: 5_000,
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk;
  });
  expect(await once(child, "close")).toEqual([1, null]);
  expect(stdout).toBe("");
  expect(stderr).toContain("[E_CONFIG]");
  expect(stderr).toContain(variable);
});
