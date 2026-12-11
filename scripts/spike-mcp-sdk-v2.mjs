// Run with Node >=20. All installs, fixtures and npm caches live in a disposable prefix.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import console from "node:console";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const self = fileURLToPath(import.meta.url);
const modes = ["full", "runtime"];
const legacyDates = ["2024-11-05", "2025-06-18", "2025-11-25"];
const modernDate = "2026-07-28";
const key = "io.modelcontextprotocol/";
const extensionId = key + "skills";
const clientInfo = { name: "spike-client", version: "1" };
const serverInfo = { name: "spike-server", version: "1" };
const versionKey = key + "protocolVersion";
const envelope = {
  [versionKey]: modernDate,
  [key + "clientInfo"]: clientInfo,
  [key + "clientCapabilities"]: {},
};
const v1 = { "@modelcontextprotocol/sdk": "1.32.1" };
const v2 = { "@modelcontextprotocol/server": "2.5.0", "@modelcontextprotocol/core": "2.5.0" };
const clientV2 = { "@modelcontextprotocol/client": "2.5.0" };
const skillBody = (name) =>
  `---\nname: ${name}\ndescription: Synthetic protocol fixture.\n---\n# ${name}\n`;
const md = skillBody("visible");
const hiddenMd = skillBody("unlisted");
const directoryUri = "skill://unlisted/references/";
const blobUri = directoryUri + "proof.bin";
const bytes = Buffer.from([0, 255, 42]);

// The fixture mirrors names/mode and representative result shape, not Hub logic.
const allNames = [
  "skill_search",
  "skill_list",
  "skill_fetch",
  "skill_files",
  "skill_read",
  "skill_stats",
  "skill_inventory",
  "skill_explain",
  "skill_path",
  "skill_history",
  "skill_audit",
];
const toolNames = (mode) =>
  mode === "full"
    ? allNames
    : allNames.filter((name) => ["skill_search", "skill_files", "skill_read"].includes(name));
const toolDefinitions = (mode) =>
  toolNames(mode).map((name) => ({
    name,
    description: `Synthetic ${mode} ${name}`,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      additionalProperties: false,
    },
  }));
const instructions = (mode) => `Synthetic ${mode} instructions`;
const success = { name: "visible", body: md, nextOffset: null };
const denied = { ok: false, code: "E_CONFIG", message: "Tool or arguments unavailable" };
const toolResult = (result, isError) => ({
  content: [{ type: "text", text: JSON.stringify(result) }],
  isError,
});
function handlers(mode) {
  return {
    list: () => ({ tools: toolDefinitions(mode) }),
    call: ({ params: { name, arguments: args } }) =>
      toolNames(mode).includes(name) && args?.name === "visible"
        ? toolResult(success, false)
        : toolResult(denied, true),
  };
}

async function fixtureV1(mode) {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { ListToolsRequestSchema, CallToolRequestSchema } =
    await import("@modelcontextprotocol/sdk/types.js");
  const server = new Server(serverInfo, {
    capabilities: { tools: {} },
    instructions: instructions(mode),
  });
  const { list, call } = handlers(mode);
  server.setRequestHandler(ListToolsRequestSchema, list);
  server.setRequestHandler(CallToolRequestSchema, call);
  return server;
}

async function fixtureV2(mode, mount) {
  const { McpServer } = await import("@modelcontextprotocol/server");
  const mcp = new McpServer(serverInfo, { instructions: instructions(mode) });
  const { list, call } = handlers(mode);
  // Preserve Hub's JSON Schema and errors rather than re-registering individual Zod tools.
  mcp.server.registerCapabilities({ tools: {} });
  mcp.server.setRequestHandler("tools/list", list);
  mcp.server.setRequestHandler("tools/call", call);
  if (mount) {
    const { SkillsExtension, skillEntry } = await import("@modelcontextprotocol/server/ext/skills");
    const visible = await skillEntry("visible", { "SKILL.md": md });
    const unlisted = await skillEntry("unlisted", {
      "SKILL.md": hiddenMd,
      "references/proof.bin": bytes,
    });
    new SkillsExtension({
      source: {
        list: async () => ({ skills: [visible] }),
        get: async (uri) => [visible, unlisted].find((entry) => entry.uri === uri),
        read: async (uri) => {
          if (uri === visible.uri) return { text: md, mimeType: "text/markdown" };
          if (uri === unlisted.uri) return { text: hiddenMd, mimeType: "text/markdown" };
          if (uri === blobUri) return { bytes, mimeType: "application/octet-stream" };
        },
        readDirectory: async (uri) =>
          uri === directoryUri ? { resources: [{ uri: blobUri, name: "proof.bin" }] } : undefined,
        listResources: async () => [{ uri: visible.uri, name: visible.frontmatter.name }],
      },
    }).attach(mcp);
  }
  return mcp;
}

async function serve(version, mode, extension) {
  console.error("spike: serving", version, mode, extension);
  if (version === "v1") {
    const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
    await (await fixtureV1(mode)).connect(new StdioServerTransport());
    return;
  }
  const { serveStdio } = await import("@modelcontextprotocol/server/stdio");
  serveStdio(
    ({ era }) =>
      fixtureV2(mode, extension === "on" || (extension === "modern-only" && era === "modern")),
    { onerror: (err) => console.error("spike SDK:", err.message) },
  );
}

function serveArgs(version, mode, extension) {
  return [self, "--serve", version, mode, extension];
}

async function wire(version, mode, extension, test) {
  const label = `${version}/${mode}/${extension}`;
  const child = spawn(process.execPath, serveArgs(version, mode, extension), {
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 15_000,
  });
  const closed = once(child, "close");
  let stderr = "";
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  // A failed fixture can close stdin before a request is sent.
  child.stdin.on("error", (error) => child.stdout.destroy(error));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const next = lines[Symbol.asyncIterator]();
  let id = 0;
  const sent = [];
  const send = (message) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  try {
    const result = await test(
      async (method, params = {}) => {
        const request = ++id;
        sent.push(request);
        send({ method, params, id: request });
        const line = await next.next();
        assert.equal(line.done, false, `stdout closed waiting for ${method}`);
        const response = JSON.parse(line.value);
        assert.equal(response.jsonrpc, "2.0");
        assert.equal(response.id, request);
        assert.notEqual(Object.hasOwn(response, "result"), Object.hasOwn(response, "error"));
        return response;
      },
      (method) => send({ method }),
    );
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], "must exit cleanly on stdin EOF");
    assert.ok(stderr.startsWith("spike: serving"), "startup diagnostic must be on stderr");
    assert.ok(stdout.endsWith("\n"), "final frame must end in newline");
    const messages = stdout
      .slice(0, -1)
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      messages.map((message) => message.id),
      sent,
      "one JSON-RPC frame per request",
    );
    return { ...result, stdoutFrames: messages.length, eofExit: 0 };
  } catch (error) {
    throw new Error(`${label}: ${error.message}\n${stderr}`, { cause: error });
  } finally {
    lines.close();
    child.stdin.end();
    await closed;
  }
}

const initialize = (protocolVersion) => ({ protocolVersion, clientInfo, capabilities: {} });
const methodMissing = (response) =>
  assert.equal(response.error?.code, -32601, JSON.stringify(response));
function resultOf(response) {
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result;
}

async function rawCell(mode, revision, extension, version = "v2") {
  const modern = revision === modernDate;
  const mounted = extension === "on" || (extension === "modern-only" && modern);
  return wire(version, mode, extension, async (request, notify) => {
    const req = (method, params) =>
      request(method, modern ? { ...params, _meta: envelope } : params);
    const handshake = resultOf(
      modern ? await req("server/discover") : await req("initialize", initialize(revision)),
    );
    assert.equal(handshake.instructions, instructions(mode));
    assert.deepEqual(handshake.capabilities.tools, {});
    assert.deepEqual(
      handshake.capabilities.extensions?.[extensionId],
      mounted ? { directoryRead: true } : undefined,
    );
    assert.equal(Boolean(handshake.capabilities.resources), mounted);
    if (modern) {
      assert.deepEqual(handshake.supportedVersions, [modernDate]);
      assert.deepEqual(handshake._meta?.[key + "serverInfo"], serverInfo);
    } else {
      assert.equal(handshake.protocolVersion, revision);
      assert.deepEqual(handshake.serverInfo, serverInfo);
      assert.equal(handshake._meta?.[key + "serverInfo"], undefined);
      notify("notifications/initialized");
    }

    const toolList = resultOf(await req("tools/list"));
    assert.deepEqual(toolList.tools, toolDefinitions(mode));
    const cases = [
      ["skill_read", { name: "visible" }, toolResult(success, false)],
      ["skill_read", { name: 17 }, toolResult(denied, true)],
      [
        "skill_fetch",
        { name: "visible" },
        mode === "full" ? toolResult(success, false) : toolResult(denied, true),
      ],
      ["unsupported", {}, toolResult(denied, true)],
    ];
    for (const [name, args, expected] of cases) {
      const { _meta, resultType, ...legacyShape } = resultOf(
        await req("tools/call", { name, arguments: args }),
      );
      assert.deepEqual(legacyShape, expected);
      assert.deepEqual(_meta?.[key + "serverInfo"], modern ? serverInfo : undefined);
      assert.equal(resultType, modern ? "complete" : undefined);
    }
    const skills = await req("skills/list");
    const get = await req("skills/get", { uri: "skill://unlisted/SKILL.md" });
    const read = await req("resources/read", { uri: "skill://unlisted/SKILL.md" });
    const directory = await req("resources/directory/read", { uri: directoryUri });
    const resources = await req("resources/list");
    if (mounted) {
      assert.deepEqual(
        resultOf(skills).skills.map(({ frontmatter }) => frontmatter.name),
        ["visible"],
      );
      assert.equal(resultOf(get).skill.frontmatter.name, "unlisted");
      assert.equal(resultOf(read).contents[0].text, hiddenMd);
      assert.equal(resultOf(directory).resources[0].uri, blobUri);
      const blob = resultOf(await req("resources/read", { uri: blobUri })).contents[0];
      assert.equal(blob.blob, bytes.toString("base64"));
      assert.deepEqual(
        resultOf(resources).resources.map(({ name }) => name),
        ["visible"],
      );
      assert.ok((await req("resources/read", { uri: "skill://unlisted/missing.md" })).error);
    } else {
      [skills, get, read, directory, resources].forEach(methodMissing);
    }
    let wrongOpening;
    let missingMeta;
    if (modern) {
      wrongOpening = (await request("initialize", initialize(legacyDates.at(-1)))).error?.code;
      missingMeta = (await request("tools/list")).error?.code;
      assert.equal(wrongOpening, -32022);
      assert.equal(missingMeta, -32602);
      assert.equal(resultOf(await req("tools/list")).tools.length, toolNames(mode).length);
    } else {
      const discovery = await req("server/discover");
      methodMissing(discovery);
      wrongOpening = discovery.error.code;
    }
    return {
      version,
      revision,
      mode,
      extension,
      handshake: modern ? "server/discover" : "initialize",
      tools: toolList.tools.length,
      skillsAndResources: mounted ? "available" : "method-not-found",
      serverInfoMeta: modern,
      wrongOpening,
      missingMeta,
    };
  });
}

async function openingErrors() {
  return wire("v2", "runtime", "off", async (request) => {
    const malformed = await request("server/discover", { _meta: { [versionKey]: modernDate } });
    assert.equal(malformed.error?.code, -32602);
    const unknown = "2099-01-01";
    const unsupported = await request("server/discover", {
      _meta: { ...envelope, [versionKey]: unknown },
    });
    assert.equal(unsupported.error?.code, -32022);
    assert.deepEqual(
      resultOf(await request("server/discover", { _meta: envelope })).supportedVersions,
      [modernDate],
    );
    // A discover probe on its own does not pin the child; it can still initialize legacy.
    assert.equal(
      resultOf(await request("initialize", initialize(unknown))).protocolVersion,
      legacyDates.at(-1),
    );
    return {
      malformed: malformed.error.code,
      unsupported: unsupported.error.code,
      legacyFallback: legacyDates.at(-1),
    };
  });
}

async function assertSdkTools(client, mode) {
  assert.deepEqual((await client.listTools()).tools, toolDefinitions(mode));
  const response = await client.callTool({ name: "skill_read", arguments: { name: "visible" } });
  assert.deepEqual(response.content, toolResult(success, false).content);
  assert.notEqual(response.isError, true);
}

async function assertSdkSkills(client) {
  const { SkillsClient } = await import("@modelcontextprotocol/client/ext/skills");
  const skills = new SkillsClient(client);
  assert.equal(skills.supported, true);
  assert.equal(skills.directoryRead, true);
  const listing = await skills.list();
  assert.deepEqual(
    listing.skills.map(({ frontmatter }) => frontmatter.name),
    ["visible"],
  );
  assert.equal(listing.ttlMs, 0);
  assert.equal(listing.cacheScope, "private");
  const entry = (await skills.get("skill://unlisted/SKILL.md")).skill;
  const file = await skills.read(entry);
  assert.equal(file.text, hiddenMd);
  assert.equal(file.verified, true);
  const attachment = await skills.read(entry, "references/proof.bin");
  assert.deepEqual(Buffer.from(attachment.bytes), bytes);
  assert.equal(attachment.verified, true);
  assert.equal((await skills.readDirectory(directoryUri)).resources[0].uri, blobUri);
}

async function sdkMatrix() {
  const { Client: Client1 } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport: Transport1 } =
    await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { Client: Client2 } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport: Transport2 } = await import("@modelcontextprotocol/client/stdio");
  const scenarios = [
    [1, "v2", "default", "legacy"],
    [2, "v1", "default", "legacy"],
    [2, "v1", "auto", "legacy"],
    [2, "v1", { pin: modernDate }, "reject"],
    [2, "v2", "default", "legacy"],
    [2, "v2", "auto", "modern"],
    [2, "v2", { pin: modernDate }, "modern"],
  ];
  const results = [];
  for (const mode of modes) {
    for (const [sdk, version, negotiation, expected] of scenarios) {
      const Client = sdk === 1 ? Client1 : Client2;
      const Transport = sdk === 1 ? Transport1 : Transport2;
      const client = new Client(clientInfo, {
        ...(negotiation === "default" ? {} : { versionNegotiation: { mode: negotiation } }),
      });
      const transport = new Transport({
        command: process.execPath,
        args: serveArgs(version, mode, "modern-only"),
        stderr: "pipe",
      });
      transport.stderr?.resume();
      try {
        if (expected === "reject") {
          await assert.rejects(client.connect(transport, { timeout: 5_000 }), /negotiat|pinned/i);
        } else {
          await client.connect(transport, { timeout: 5_000 });
          if (sdk === 2) assert.equal(client.getProtocolEra(), expected);
          assert.equal(client.getInstructions(), instructions(mode));
          assert.equal(
            Boolean(client.getServerCapabilities()?.extensions?.[extensionId]),
            expected === "modern",
          );
          await assertSdkTools(client, mode);
          if (expected === "modern") await assertSdkSkills(client);
        }
        results.push({ sdk, version, mode, negotiation, observed: expected });
      } catch (error) {
        throw new Error(
          `SDK client case ${JSON.stringify({ sdk, version, mode, negotiation })}: ${error.message}`,
          {
            cause: error,
          },
        );
      } finally {
        await client.close();
        await transport.close();
      }
    }
  }
  return results;
}

async function inMemory() {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { Server } = await import("@modelcontextprotocol/server");
  const rows = [];
  for (const mode of modes) {
    const mcp = await fixtureV2(mode, false);
    const server = mcp.server;
    // Return the underlying Server to preserve connect/close instead of returning the McpServer wrapper.
    assert.ok(server instanceof Server);
    const client = new Client(clientInfo);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverSide);
      await client.connect(clientSide);
      await assertSdkTools(client, mode);
      rows.push({ mode, connect: true, tools: toolNames(mode).length });
    } finally {
      await client.close();
      await server.close();
    }
  }
  return rows;
}

async function matrix() {
  const { SUPPORTED_PROTOCOL_VERSIONS } = await import("@modelcontextprotocol/core/internal");
  assert.deepEqual(SUPPORTED_PROTOCOL_VERSIONS, [
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
  ]);
  const raw = [];
  for (const mode of modes) {
    for (const revision of [...legacyDates, modernDate]) {
      for (const extension of ["off", "on", "modern-only"]) {
        try {
          raw.push(await rawCell(mode, revision, extension));
        } catch (error) {
          throw new Error(`Protocol ${revision}: ${error.message}`, { cause: error });
        }
      }
    }
    raw.push(await rawCell(mode, legacyDates.at(-1), "off", "v1"));
  }
  console.log(
    JSON.stringify({
      node: process.version,
      SUPPORTED_PROTOCOL_VERSIONS,
      raw,
      openingErrors: await openingErrors(),
      clients: await sdkMatrix(),
      legacyInMemory: await inMemory(),
    }),
  );
}

async function serverOnlyMatrix() {
  const rows = [];
  for (const mode of modes) {
    for (const revision of [legacyDates.at(-1), modernDate]) {
      rows.push(await rawCell(mode, revision, "modern-only"));
    }
  }
  console.log(JSON.stringify(rows));
}

async function install(root, env, name, dependencies) {
  const prefix = path.join(root, name);
  await mkdir(prefix);
  await writeFile(
    path.join(prefix, "package.json"),
    JSON.stringify({ private: true, dependencies }),
  );
  await exec(
    "npm",
    [
      "install",
      "--engine-strict",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--registry=https://registry.npmjs.org",
      "--userconfig=" + path.join(root, "user.npmrc"),
      "--globalconfig=" + path.join(root, "global.npmrc"),
      "--cache=" + path.join(root, "npm-cache"),
      "--fetch-retries=1",
      "--fetch-timeout=20000",
    ],
    { cwd: prefix, env, timeout: 120_000 },
  );
  return prefix;
}

async function logicalBytes(dir, skipLock = false) {
  let total = 0;
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (skipLock && item.name === ".package-lock.json") continue;
    const file = path.join(dir, item.name);
    if (item.isDirectory()) total += await logicalBytes(file);
    else if (item.isFile()) total += (await stat(file)).size;
  }
  return total;
}

async function packageMetrics(prefix, direct) {
  const { packages } = JSON.parse(await readFile(path.join(prefix, "package-lock.json"), "utf8"));
  const npmPackages = Object.entries(packages).filter(([name]) => name);
  return {
    packages: npmPackages.length,
    logicalBytes: await logicalBytes(path.join(prefix, "node_modules"), true),
    resolved: Object.fromEntries(npmPackages.map(([name, entry]) => [name, entry.version])),
    direct: Object.fromEntries(
      Object.keys(direct).map((name) => {
        const { version, engines, dependencies } = packages[`node_modules/${name}`];
        return [name, { version, engines, dependencies }];
      }),
    ),
  };
}

async function main() {
  assert.ok(Number(process.versions.node.split(".")[0]) >= 20, "Node >=20 required");
  const root = await mkdtemp(path.join(tmpdir(), "skill-hub-sdk-v2-spike-"));
  try {
    const home = path.join(root, "home");
    await mkdir(home);
    const env = {
      PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
      HOME: home,
      USERPROFILE: home,
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_STATE_HOME: path.join(home, "state"),
      SKILL_HUB_HOME: path.join(home, "hub"),
      SKILL_HUB_MCP_NO_START: "1",
    };
    const merged = { ...v1, ...v2, ...clientV2 };
    const harness = await install(root, env, "harness", merged);
    const copied = path.join(harness, path.basename(self));
    await copyFile(self, copied);
    const { stdout } = await exec(process.execPath, [copied, "--matrix"], {
      cwd: harness,
      env,
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const v1Prefix = await install(root, env, "v1-only", v1);
    const v2Prefix = await install(root, env, "v2-server-only", v2);
    const candidate = path.join(v2Prefix, path.basename(self));
    await copyFile(self, candidate);
    const serverOnly = await exec(process.execPath, [candidate, "--server-only"], {
      cwd: v2Prefix,
      env,
      timeout: 60_000,
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          platform: process.platform + "/" + process.arch,
          ...JSON.parse(stdout),
          serverOnly: JSON.parse(serverOnly.stdout),
          install: {
            v1Only: await packageMetrics(v1Prefix, v1),
            v2ServerOnly: await packageMetrics(v2Prefix, v2),
            mixedHarness: await packageMetrics(harness, merged),
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--serve") await serve(...process.argv.slice(3));
else if (process.argv[2] === "--matrix") await matrix();
else if (process.argv[2] === "--server-only") await serverOnlyMatrix();
else await main();
