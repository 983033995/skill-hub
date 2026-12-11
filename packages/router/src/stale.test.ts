import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  appendUsage,
  buildCatalog,
  estimateContext,
  parseSkillMd,
  writeCatalog,
} from "@skill-hub/core";
import { expect, it, vi } from "vitest";
import { skillStale } from "./stale.js";

it("reports missing telemetry as unknown and separates first reads from attachments and continuations", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "skill-stale-"));
  try {
    vi.stubEnv("SKILL_HUB_HOME", root);
    const canonical = path.join(root, "skills");
    const native = path.join(root, "native");
    const configPath = path.join(root, "config.yaml");
    const catalogPath = path.join(root, "catalog.json");
    const log = path.join(root, "usage.jsonl");
    const now = new Date("2026-12-11T00:00:00Z");
    const manifest = (name: string) =>
      "---\nname: " + name + "\ndescription: Use when testing\n---\nBody\n";
    const skills = [];
    for (const name of ["zero", "once", "twice"]) {
      const dir = path.join(canonical, name);
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, "SKILL.md");
      await writeFile(file, manifest(name));
      skills.push(await parseSkillMd(file));
    }
    await mkdir(path.join(native, "once"), { recursive: true });
    await writeFile(path.join(native, "once", "SKILL.md"), manifest("once") + "native");
    await writeCatalog(catalogPath, buildCatalog(skills));
    await writeFile(
      configPath,
      "version: 1\ncanonical_dir: " +
        canonical +
        "\nagents:\n  - id: fixture\n    skills_dir: " +
        native +
        "\n    enabled: true\n",
    );
    // A manifest can drift into a lint error after indexing.
    await writeFile(path.join(canonical, "zero", "SKILL.md"), manifest("wrong-name"));
    const options = { catalogPath, configPath, now };
    vi.stubEnv("SKILL_HUB_USAGE_LOG", log);
    expect((await skillStale(options)).neverRead).toEqual({ status: "unknown", items: null });
    for (const [name, kind, phase] of [
      ["zero", "attachment", "initial"],
      ["zero", "body", "continuation"],
      ["once", "body", "initial"],
      ["twice", "body", "initial"],
      ["twice", "body", "initial"],
    ] as const) {
      await appendUsage(log, {
        version: 1,
        at: now.toISOString(),
        origin: "mcp",
        operation: "read",
        success: true,
        name,
        kind,
        phase,
        content: estimateContext("sample"),
      });
    }
    const before = await readFile(log, "utf8");
    const result = await skillStale(options);
    expect(result.neverRead.items?.map(({ name }) => name)).toEqual(["zero"]);
    expect(result.rarelyRead.items?.map(({ name }) => name)).toEqual(["once", "zero"]);
    expect(result.nativeCopies).toMatchObject([{ name: "once", comparison: "different" }]);
    expect(result.lintErrors).toMatchObject([{ name: "zero", findings: [{ code: "L001" }] }]);
    expect(await readFile(log, "utf8")).toBe(before);
    vi.stubEnv("SKILL_HUB_USAGE_LOG", undefined);
    expect((await skillStale(options)).rarelyRead).toEqual({ status: "unknown", items: null });
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
