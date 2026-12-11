import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadExternalScanner, type ExternalScannerExecutor } from "./external-scanner.js";
import { hashSkillTree } from "./tree.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "scanner-fixture-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  const source = path.join(root, "example");
  await mkdir(bin);
  await mkdir(source);
  await mkdir(path.join(source, ".git"));
  await writeFile(path.join(source, ".git", "private"), "Must not be copied");
  await writeFile(path.join(source, "SKILL.md"), "---\nname: example\n---\nSynthetic text\n");
  const binary = path.join(bin, "snyk-agent-scan");
  await writeFile(binary, "fixture marker, never executed", { mode: 0o700 });
  const env = {
    PATH: bin,
    HOME: root,
    SNYK_API: "irrelevant",
    PUSH_KEY: "must-not-inherit",
    SKILL_HUB_EXTERNAL_SCANNER: "agent-scan",
    SKILL_HUB_EXTERNAL_SCANNER_ALLOW_UPLOAD: "1",
  };
  return { env, source, binary, hash: await hashSkillTree(source) };
}

function report(cwd: string) {
  return {
    scan_path_responses: [
      {
        path: cwd,
        server_risks: [],
        skill_risks: [
          {
            name: "example",
            files: [{ name: "SKILL.md", type: "instruction" }],
            risk_indexes: { private_data: { score: 900, evidence: "secret fixture evidence" } },
          },
        ],
      },
    ],
  };
}

it("does not invoke any command when disabled, misconfigured, or an executable is missing", async () => {
  const run = vi.fn<ExternalScannerExecutor>();
  expect(loadExternalScanner({}, run)).toBeUndefined();
  expect(loadExternalScanner({ SKILL_HUB_EXTERNAL_SCANNER: "off" }, run)).toBeUndefined();
  expect(() => loadExternalScanner({ SKILL_HUB_EXTERNAL_SCANNER: "unknown" }, run)).toThrow(
    expect.objectContaining({ code: "E_CONFIG" }),
  );
  expect(() => loadExternalScanner({ SKILL_HUB_EXTERNAL_SCANNER: "agent-scan" }, run)).toThrow(
    expect.objectContaining({ code: "E_CONFIG" }),
  );
  const f = await fixture();
  const scanner = loadExternalScanner({ ...f.env, PATH: ".:" + f.source }, run)!;
  expect(await scanner.scan(f.source, f.hash)).toMatchObject({ complete: false });
  expect(run).not.toHaveBeenCalled();
});

it("scans only an isolated verified snapshot and drops upstream evidence", async () => {
  const f = await fixture();
  let scratch = "";
  const run = vi.fn<ExternalScannerExecutor>(async (binary, args, options) => {
    expect(await readFile(binary, "utf8")).toBe("fixture marker, never executed");
    scratch = options.cwd;
    expect(options.env.HOME).toBe(path.join(scratch, "home"));
    expect(options.env).not.toHaveProperty("PUSH_KEY");
    expect(options.env).not.toHaveProperty("SNYK_API");
    if (args[0] === "--version") return "0.7.4\n";
    const target = args.at(-1)!;
    expect(path.dirname(path.dirname(target))).toBe(scratch);
    expect(await hashSkillTree(path.dirname(target))).toBe(f.hash);
    expect(args).toContain(path.join(scratch, "scan-state.json"));
    expect(args).toContain(path.join(scratch, "config.yaml"));
    expect(args).not.toContain("--dangerously-run-mcp-servers");
    await expect(access(path.join(path.dirname(target), ".git"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    return JSON.stringify(report(scratch));
  });
  const result = await loadExternalScanner(f.env, run)!.scan(f.source, f.hash);
  expect(result).toMatchObject({
    complete: true,
    findings: [{ ruleId: "agent-scan:private_data", severity: "high", excerpt: "[内容省略]" }],
  });
  expect(JSON.stringify(result)).not.toContain("secret fixture evidence");
  expect(run).toHaveBeenCalledTimes(2);
  await expect(access(scratch)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  "unsupported version",
  "process timeout",
  "nonzero exit",
  "invalid JSON",
  "missing target",
  "wrong path",
  "extra MCP server",
  "operational error",
  "unknown schema",
  "snapshot drift",
  "missing attachment",
  "source drift",
])("returns incomplete for %s", async (failure) => {
  const f = await fixture();
  if (failure === "missing attachment") await writeFile(path.join(f.source, "notes.md"), "Fixture");
  const run = vi.fn<ExternalScannerExecutor>(async (_, args, { cwd }) => {
    if (args[0] === "--version") return failure === "unsupported version" ? "99.0.0" : "0.7.4";
    if (failure === "process timeout" || failure === "nonzero exit")
      throw new Error("private output");
    if (failure === "invalid JSON") return "private output";
    if (failure === "unknown schema") return "{}";
    if (failure === "missing target") return JSON.stringify({ scan_path_responses: [] });
    if (failure === "wrong path") return JSON.stringify(report(f.source));
    if (failure === "snapshot drift") await writeFile(args.at(-1)!, "Changed during scan");
    const response = report(cwd);
    if (failure === "extra MCP server")
      Object.assign(response.scan_path_responses[0]!, { server_risks: [{}] });
    if (failure === "operational error")
      Object.assign(response.scan_path_responses[0]!, { error: { is_failure: false } });
    return JSON.stringify(response);
  });
  const hash = await hashSkillTree(f.source);
  if (failure === "source drift")
    await writeFile(path.join(f.source, "new.md"), "Changed at source");
  const result = await loadExternalScanner(f.env, run)!.scan(f.source, hash);
  expect(result.complete).toBe(false);
  expect(JSON.stringify(result)).not.toContain("private output");
  if (failure === "unsupported version") expect(run).toHaveBeenCalledTimes(1);
  if (failure === "source drift") expect(run).not.toHaveBeenCalled();
});
