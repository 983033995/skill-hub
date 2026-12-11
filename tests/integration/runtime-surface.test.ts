import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "../../apps/mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../../apps/mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { buildCatalog, estimateContext, scanSkills, writeCatalog } from "@skill-hub/core";
import { afterEach, describe, expect, it, vi } from "vitest";

const roots: string[] = [];
const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL("../../apps/cli/dist/index.js", import.meta.url));
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("integration: runtime CLI/MCP surface", () => {
  it("lists, reads paged Skill text and browses safe attachment entries over MCP", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-hub-runtime-surface-"));
    roots.push(root);
    const home = path.join(root, "hub");
    const skills = path.join(home, "skills");
    const skill = path.join(skills, "surface-skill");
    await mkdir(path.join(skill, "references"), { recursive: true });
    await writeFile(
      path.join(skill, "SKILL.md"),
      "---\nname: surface-skill\ndescription: runtime surface fixture\n---\n\nlong body\n",
      "utf8",
    );
    await writeFile(path.join(skill, "references", "guide.md"), "guide text", "utf8");
    const metas = await scanSkills(skills);
    await writeCatalog(path.join(home, "catalog.json"), buildCatalog(metas));
    vi.stubEnv("SKILL_HUB_HOME", home);
    vi.stubEnv("SKILL_HUB_MCP_NO_START", "1");

    const { createSkillHubMcpServer } = await import("../../apps/mcp-server/src/index.js");
    const server = await createSkillHubMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "runtime-surface-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["skill_list", "skill_fetch", "skill_files", "skill_read"]),
      );
      expect(client.getInstructions()).toContain("that exact name");
      expect(client.getInstructions()).toContain("user's task content as the skill_search query");

      const listed = await callJson(client, "skill_list", { query: "surface", limit: 1 });
      expect(listed).toMatchObject({ total: 1, offset: 0, nextOffset: null });
      expect(listed.skills[0]).toMatchObject({ name: "surface-skill" });

      const files = await callJson(client, "skill_files", { name: "surface-skill" });
      expect(files.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "SKILL.md", type: "file" }),
          expect.objectContaining({ path: "references", type: "directory" }),
        ]),
      );

      const first = await callJson(client, "skill_read", {
        name: "surface-skill",
        max_chars: 8,
      });
      expect(first).toMatchObject({ body: "---\nname", offset: 0, nextOffset: 8 });
      const next = await callJson(client, "skill_fetch", {
        name: "surface-skill",
        offset: first.nextOffset,
        max_chars: 4,
      });
      expect(next).toMatchObject({ body: ": su", offset: 8, nextOffset: 12 });

      const attachment = await callJson(client, "skill_read", {
        name: "surface-skill",
        file: "references/guide.md",
      });
      expect(attachment).toMatchObject({ body: "guide text", file: "references/guide.md" });

      const invalid = await client.callTool({
        name: "skill_fetch",
        arguments: { name: "surface-skill", offset: "0" },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.parse(textContent(invalid))).toMatchObject({ code: "E_CONFIG" });
      for (const name of ["skill_fetch", "skill_files", "skill_read", "skill_audit"]) {
        await expectSuggestions(client, name, "surfaec-skill", ["surface-skill"]);
      }
      await expectSuggestions(client, "skill_read", "xyzzy", []);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("runtime mode exposes only three tools and keeps safe paging/attachment access", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "skill-hub-minimal-runtime-"));
    roots.push(home);
    const root = path.join(home, "skills", "runtime-proof");
    await mkdir(path.join(root, "references"), { recursive: true });
    await writeFile(
      path.join(root, "SKILL.md"),
      "---\nname: runtime-proof\ndescription: specialized runtime proof\n---\n" +
        "body ".repeat(2000),
    );
    await writeFile(path.join(root, "references", "proof.txt"), "fixture-proof");
    await writeCatalog(
      path.join(home, "catalog.json"),
      buildCatalog(await scanSkills(path.join(home, "skills"))),
    );
    vi.stubEnv("SKILL_HUB_HOME", home);
    vi.stubEnv("SKILL_HUB_MCP_NO_START", "1");
    const { createSkillHubMcpServer } = await import("../../apps/mcp-server/src/index.js");
    const server = await createSkillHubMcpServer({ mode: "runtime" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "minimal-runtime-test", version: "1" });
    await server.connect(st);
    await client.connect(ct);
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
        "skill_search",
        "skill_files",
        "skill_read",
      ]);
      expect(client.getInstructions()).toContain("skill_read");
      expect(client.getInstructions()).not.toContain("skill_fetch");
      expect(client.getInstructions()).toContain(
        "This server does not disable native Skill discovery.",
      );
      const found = await callJson(client, "skill_search", { query: "specialized runtime proof" });
      expect(found.results[0]).toMatchObject({ name: "runtime-proof", scope: "user" });
      expect(found.results[0]).not.toHaveProperty("path");
      expect(found).toHaveProperty("index_rebuild_recommended");
      const first = await callJson(client, "skill_read", { name: "runtime-proof" });
      expect(first.body).toHaveLength(8000);
      expect(first.nextOffset).toBe(8000);
      const next = await callJson(client, "skill_read", {
        name: "runtime-proof",
        offset: first.nextOffset,
        max_chars: 100,
      });
      expect(next.hash).toBe(first.hash);
      const files = await callJson(client, "skill_files", {
        name: "runtime-proof",
        path: "references",
      });
      expect(files.files[0].path).toBe("references/proof.txt");
      expect(
        (await callJson(client, "skill_read", { name: "runtime-proof", file: files.files[0].path }))
          .body,
      ).toBe("fixture-proof");
      for (const name of ["skill_fetch", "skill_list", "skill_audit", "skill_stats"]) {
        const rejected = await client.callTool({ name, arguments: { name: "runtime-proof" } });
        expect(rejected.isError).toBe(true);
        expect(JSON.parse(textContent(rejected)).code).toBe("E_CONFIG");
      }
      const outside = await client.callTool({
        name: "skill_read",
        arguments: { name: "runtime-proof", file: "../outside.txt" },
      });
      expect(outside.isError).toBe(true);
      expect(JSON.parse(textContent(outside)).code).toBe("E_PATH");
      await expectSuggestions(client, "skill_read", "runtiem-proof", ["runtime-proof"]);
      await expectSuggestions(client, "skill_files", "runtiem-proof", ["runtime-proof"]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("rejects an invalid MCP mode rather than silently exposing all tools", async () => {
    vi.stubEnv("SKILL_HUB_MCP_NO_START", "1");
    vi.stubEnv("SKILL_HUB_MCP_MODE", "unknown");
    const { createSkillHubMcpServer } = await import("../../apps/mcp-server/src/index.js");
    await expect(createSkillHubMcpServer()).rejects.toMatchObject({ code: "E_CONFIG" });
  });

  it.each(["full", "runtime"] as const)(
    "negotiates outline, section and revalidation over MCP %s",
    async (mode) => {
      const { fixtures } = await largeSkillFixtures();
      const { createSkillHubMcpServer } = await import("../../apps/mcp-server/src/index.js");
      const server = await createSkillHubMcpServer({ mode });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "progressive-runtime-test", version: "1" });
      await server.connect(st);
      await client.connect(ct);
      try {
        const read = (args: Record<string, unknown>) => callJson(client, "skill_read", args);
        const tool = (await client.listTools()).tools.find(({ name }) => name === "skill_read");
        expect(tool?.description).toContain('mode="outline"');
        expect(tool?.inputSchema.properties).toMatchObject({
          mode: { enum: ["full", "outline"] },
          section: { type: "string" },
          if_none_match: { type: "string" },
        });
        for (const { name, raw, sectionBody } of fixtures) {
          const full = await read({ name });
          const outline = await read({ name, mode: "outline", max_chars: 1 });
          // Compare complete JSON payloads against the legacy first response at this surface's default limit.
          const tokens = (payload: object) =>
            estimateContext(JSON.stringify(payload)).estimatedTokens;
          expect(tokens(outline)).toBeLessThanOrEqual(tokens(full) / 2);
          expect(outline).toMatchObject({
            totalChars: raw.length,
            hash: full.hash,
            sections: [
              expect.objectContaining({ slug: "快速开始" }),
              expect.objectContaining({ slug: "详细说明" }),
            ],
          });
          const section = await read({ name, section: "快速开始", max_chars: 4 });
          const next = await read({ name, section: "快速开始", offset: section.nextOffset });
          expect(section).toMatchObject({
            nextOffset: 4,
            totalChars: sectionBody.length,
            fileTotalChars: raw.length,
            hash: full.hash,
          });
          expect(`${section.body}${next.body}`).toBe(sectionBody);
          expect(await read({ name, if_none_match: (full.hash as string).slice(7) })).toMatchObject(
            {
              notModified: true,
              hash: full.hash,
              body: "",
              totalChars: raw.length,
            },
          );
        }
        const { name } = fixtures[0]!;
        for (const args of [
          { mode: "bad" },
          { mode: "outline", section: "快速开始" },
          { if_none_match: "old", offset: 1 },
        ]) {
          const result = await client.callTool({
            name: "skill_read",
            arguments: { name, ...args },
          });
          expect(result.isError).toBe(true);
          expect(JSON.parse(textContent(result))).toMatchObject({ code: "E_CONFIG" });
        }
        const missing = await client.callTool({
          name: "skill_read",
          arguments: { name, section: "missing" },
        });
        expect(missing.isError).toBe(true);
        expect(JSON.parse(textContent(missing))).toMatchObject({
          code: "E_NOT_FOUND",
          details: {
            sections: expect.arrayContaining([expect.objectContaining({ slug: "快速开始" })]),
          },
        });
      } finally {
        await client.close();
        await server.close();
      }
    },
  );

  it("compiled CLI exposes outlines, section continuation and unchanged content", async () => {
    const { fixtures } = await largeSkillFixtures();
    const { name, sectionBody } = fixtures[0]!;
    const cli = (...args: string[]) => exec(process.execPath, [cliPath, "read", name, ...args]);
    const outline = await cli("--outline");
    expect(outline.stdout).toContain("[快速开始]");
    expect(outline.stdout).not.toContain("supporting explanation");
    const page = await cli("--section", "快速开始", "--max-chars", "4");
    expect(page.stdout).toBe(sectionBody.slice(0, 4));
    expect(page.stderr).toContain("--section '快速开始' --offset 4");
    const next = await cli("--section", "快速开始", "--offset", "4");
    expect(page.stdout + next.stdout).toBe(sectionBody);
    const data = JSON.parse((await cli("--mode", "outline", "--json")).stdout);
    const current = await cli("--if-none-match", data.hash);
    expect(current.stdout).toBe("");
    expect(current.stderr).toContain("内容未变更");
    vi.stubEnv("SKILL_HUB_READ_POLICY", "auto-outline");
    expect(JSON.parse((await cli("--json")).stdout)).toMatchObject({ autoOutline: true });
    expect(JSON.parse((await cli("--mode", "full", "--json")).stdout)).not.toHaveProperty(
      "autoOutline",
    );
  }, 15000);
});

async function largeSkillFixtures() {
  const home = await mkdtemp(path.join(tmpdir(), "skill-hub-outline-surface-"));
  roots.push(home);
  const skills = path.join(home, "skills");
  const fixtures = await Promise.all(
    [
      ["ego-browser", 320],
      ["multi-provider-image-tts", 440],
      ["home-computer-coordination", 560],
    ].map(async ([name, count]) => {
      const dir = path.join(skills, String(name));
      await mkdir(dir, { recursive: true });
      const sectionBody = "# 快速开始\n先检查输入🙂。\n";
      const raw =
        `---\nname: ${name}\ndescription: Synthetic large Skill\nmetadata:\n  skill-hub-core: [快速开始]\n---\nIntro paragraph.\n\n` +
        sectionBody +
        "# 详细说明\n" +
        "Repeated supporting explanation for this synthetic fixture.\n".repeat(Number(count));
      await writeFile(path.join(dir, "SKILL.md"), raw);
      return { name: String(name), raw, sectionBody };
    }),
  );
  await writeCatalog(path.join(home, "catalog.json"), buildCatalog(await scanSkills(skills)));
  vi.stubEnv("SKILL_HUB_HOME", home);
  vi.stubEnv("SKILL_HUB_CONFIG", "");
  vi.stubEnv("SKILL_HUB_MCP_NO_START", "1");
  vi.stubEnv("SKILL_HUB_READ_POLICY", "");
  vi.stubEnv("SKILL_HUB_USAGE_LOG", "");
  return { fixtures };
}

async function expectSuggestions(
  client: Client,
  tool: string,
  name: string,
  suggestions: string[],
) {
  const result = await client.callTool({ name: tool, arguments: { name } });
  expect(result.isError).toBe(true);
  const payload = JSON.parse(textContent(result));
  const hint = suggestions.length ? `Did you mean: ${suggestions.join(", ")}? ` : "";
  expect(payload).toEqual({
    ok: false,
    code: "E_NOT_FOUND",
    message: `skill 不存在: ${name} ${hint}Use skill_search for task-based lookup.`,
    details: { name, suggestions },
  });
}

async function callJson(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).not.toBe(true);
  return JSON.parse(textContent(result)) as Record<string, unknown>;
}

function textContent(result: { content: Array<{ type: string; text?: string }> }): string {
  const content = result.content[0];
  if (!content || content.type !== "text" || content.text === undefined) {
    throw new Error("MCP tool did not return text content");
  }
  return content.text;
}
