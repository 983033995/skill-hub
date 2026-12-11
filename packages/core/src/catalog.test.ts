import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildCatalog,
  catalogHash,
  catalogToSkillMetas,
  parseCatalogJson,
  readCatalog,
  updateCatalog,
  upsertSkills,
  writeCatalog,
} from "./catalog.js";
import type { SkillMeta } from "./types.js";

const sample: SkillMeta = {
  name: "sample-skill",
  description: "d",
  path: "/tmp/sample-skill",
  hash: "sha256:abc",
  mtimeMs: 1,
  provenance: {
    scope: "project",
    sourceType: "local",
    sourceRef: "/repo/.claude/skills",
    revision: "abc",
  },
};

describe("catalog", () => {
  it("build and round-trip", async () => {
    const cat = buildCatalog([sample]);
    expect(cat.skills["sample-skill"]?.hash).toBe("sha256:abc");
    const metas = catalogToSkillMetas(cat);
    expect(metas).toHaveLength(1);

    const dir = await mkdtemp(path.join(tmpdir(), "skill-hub-cat-"));
    const file = path.join(dir, "catalog.json");
    await writeCatalog(file, cat);
    const raw = await readFile(file, "utf8");
    expect(raw).toContain("sample-skill");
    const loaded = await readCatalog(file);
    expect(loaded.skills["sample-skill"]?.name).toBe("sample-skill");
    expect(loaded.skills["sample-skill"]?.provenance).toEqual(sample.provenance);
    expect(catalogToSkillMetas(loaded)[0]?.provenance).toEqual(sample.provenance);
  });

  it("skip on hash conflict when requested", () => {
    const cat = buildCatalog([sample]);
    const { skipped, updated, catalog } = upsertSkills(
      cat,
      [{ ...sample, hash: "sha256:other", description: "new" }],
      { skipOnHashConflict: true },
    );
    expect(skipped).toEqual(["sample-skill"]);
    expect(updated).toEqual([]);
    expect(catalog.skills["sample-skill"]?.hash).toBe("sha256:abc");
  });

  it("keeps legacy entries readable without provenance", () => {
    const legacy = {
      version: 1 as const,
      updatedAt: new Date(0).toISOString(),
      skills: {
        legacy: {
          name: "legacy",
          description: "legacy skill",
          path: "/tmp/legacy",
          hash: "sha256:legacy",
        },
      },
    };
    const metas = catalogToSkillMetas(legacy);
    expect(metas[0]?.name).toBe("legacy");
    expect(metas[0]?.provenance).toBeUndefined();
  });

  it("preserves existing catalog permissions and uses private permissions for new files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "skill-hub-cat-mode-"));
    const file = path.join(dir, "catalog.json");
    await writeCatalog(file, buildCatalog([sample]));
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    await chmod(file, 0o644);
    await updateCatalog(file, (current) => upsertSkills(current, []).catalog);
    expect((await stat(file)).mode & 0o777).toBe(0o644);

    const privateFile = path.join(dir, "private-catalog.json");
    await updateCatalog(privateFile, () => buildCatalog([sample]));
    expect((await stat(privateFile)).mode & 0o777).toBe(0o600);
  });

  it("merges catalog updates serialized against the latest on-disk snapshot", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "skill-hub-cat-update-"));
    const file = path.join(dir, "catalog.json");
    await writeCatalog(file, buildCatalog([sample]));

    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstReady = new Promise<void>((resolve) => (firstEntered = resolve));
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    const first = updateCatalog(file, async (current) => {
      firstEntered();
      await firstGate;
      return upsertSkills(current, [{ ...sample, name: "managed-alpha" }]).catalog;
    });
    await firstReady;
    const second = updateCatalog(
      file,
      (current) => upsertSkills(current, [{ ...sample, name: "concurrent-entry" }]).catalog,
    );
    await expect(second).rejects.toMatchObject({ code: "E_CONFLICT" });
    releaseFirst();
    await first;

    const retry = await updateCatalog(
      file,
      (current) => upsertSkills(current, [{ ...sample, name: "concurrent-entry" }]).catalog,
    );
    const final = await readCatalog(file);
    expect(Object.keys(final.skills).sort()).toEqual([
      "concurrent-entry",
      "managed-alpha",
      "sample-skill",
    ]);
    expect(Object.keys(retry.previousCatalog.skills)).toContain("managed-alpha");
  });

  it("catalog hash ignores updatedAt", () => {
    const first = buildCatalog([sample], new Date(1));
    const second = {
      version: 1 as const,
      updatedAt: new Date(2).toISOString(),
      skills: { [sample.name]: { ...first.skills[sample.name]! } },
    };
    expect(catalogHash(first)).toBe(catalogHash(second));
  });

  it("rejects malformed skill entries regardless of key order", () => {
    const valid = buildCatalog([sample]);
    const validEntry = valid.skills[sample.name]!;
    for (const skills of [
      { unrelated: null, [sample.name]: validEntry },
      { [sample.name]: validEntry, unrelated: null },
      { [sample.name]: { name: "only-name" } },
    ]) {
      expect(() =>
        parseCatalogJson(
          JSON.stringify({ version: 1, updatedAt: valid.updatedAt, skills }),
          "/tmp/catalog.json",
        ),
      ).toThrowError(expect.objectContaining({ code: "E_PARSE" }));
    }
  });

  it("rejects mismatched keys, duplicate names across keys, and invalid provenance fields", () => {
    const valid = buildCatalog([sample]);
    const validEntry = valid.skills[sample.name]!;
    for (const skills of [
      { wrongKey: validEntry },
      { [sample.name]: validEntry, aliasKey: validEntry },
      { aliasKey: validEntry, [sample.name]: validEntry },
      { [sample.name]: { ...validEntry, provenance: { sourceRef: { toString: null } } } },
      { [sample.name]: { ...validEntry, provenance: { scope: "global" } } },
      { [sample.name]: { ...validEntry, provenance: { sourceType: "npm" } } },
      { [sample.name]: { ...validEntry, provenance: { status: "unknown" } } },
      { [sample.name]: { ...validEntry, provenance: { revision: 123 } } },
      { [sample.name]: { ...validEntry, provenance: { overlayOf: false } } },
    ]) {
      expect(() =>
        parseCatalogJson(
          JSON.stringify({ version: 1, updatedAt: valid.updatedAt, skills }),
          "/tmp/catalog.json",
        ),
      ).toThrowError(expect.objectContaining({ code: "E_PARSE" }));
    }

    const withProvenance = parseCatalogJson(
      JSON.stringify({
        version: 1,
        updatedAt: valid.updatedAt,
        skills: {
          [sample.name]: {
            ...validEntry,
            provenance: {
              scope: "user",
              sourceType: "local",
              sourceRef: "/tmp/source",
              revision: "abc123",
              status: "active",
              overlayOf: "base-skill",
            },
          },
        },
      }),
      "/tmp/catalog.json",
    );
    expect(withProvenance.skills[sample.name]?.provenance?.sourceRef).toBe("/tmp/source");
  });
});

it("archives as a batch under the catalog lock, rejects stale plans, and keeps history", async () => {
  const { archiveCatalogSkills, unarchiveCatalogSkills } = await import("./catalog.js");
  const { readHistory } = await import("./history.js");
  const root = await mkdtemp(path.join(tmpdir(), "skill-archive-"));
  try {
    const catalogPath = path.join(root, "catalog.json");
    const historyPath = path.join(root, "history.jsonl");
    await writeCatalog(catalogPath, buildCatalog([sample]));
    const options = { catalogPath, historyPath, names: [sample.name] };
    const original = await readFile(catalogPath, "utf8");
    const preview = await archiveCatalogSkills(options);
    expect(preview.items).toEqual([{ name: sample.name, before: "active", after: "archived" }]);
    expect(await readFile(catalogPath, "utf8")).toBe(original);
    await expect(readFile(historyPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(archiveCatalogSkills({ ...options, dryRun: false })).rejects.toMatchObject({
      code: "E_CONFIG",
    });
    await expect(
      archiveCatalogSkills({ ...options, names: [sample.name, "missing"] }),
    ).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    await updateCatalog(
      catalogPath,
      (current) => upsertSkills(current, [{ ...sample, hash: "sha256:changed" }]).catalog,
    );
    await expect(
      archiveCatalogSkills({ ...options, dryRun: false, planToken: preview.planToken }),
    ).rejects.toMatchObject({ code: "E_CONFLICT" });
    const next = await archiveCatalogSkills(options);
    await writeFile(catalogPath + ".lock", "another writer");
    await expect(
      archiveCatalogSkills({ ...options, dryRun: false, planToken: next.planToken }),
    ).rejects.toMatchObject({ code: "E_CONFLICT" });
    await rm(catalogPath + ".lock");
    await archiveCatalogSkills({ ...options, dryRun: false, planToken: next.planToken });
    await updateCatalog(
      catalogPath,
      (current) =>
        upsertSkills(current, [
          { ...sample, hash: "sha256:updated", provenance: { status: "active" } },
        ]).catalog,
    );
    expect((await readCatalog(catalogPath)).skills[sample.name]).toMatchObject({
      hash: "sha256:updated",
      provenance: { status: "archived" },
    });
    const restore = await unarchiveCatalogSkills(options);
    await unarchiveCatalogSkills({ ...options, dryRun: false, planToken: restore.planToken });
    expect((await readCatalog(catalogPath)).skills[sample.name]?.provenance?.status).toBe("active");
    expect((await readHistory(historyPath)).map((event) => event.action)).toEqual([
      "archive",
      "unarchive",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("restores the previous catalog if appending archive history fails", async () => {
  const { archiveCatalogSkills } = await import("./catalog.js");
  const history = await import("./history.js");
  const root = await mkdtemp(path.join(tmpdir(), "skill-archive-"));
  const append = vi.spyOn(history, "appendHistoryBatch").mockRejectedValueOnce(new Error("EIO"));
  try {
    const catalogPath = path.join(root, "catalog.json");
    await writeCatalog(catalogPath, buildCatalog([sample]));
    const options = {
      catalogPath,
      historyPath: path.join(root, "history.jsonl"),
      names: [sample.name],
    };
    const preview = await archiveCatalogSkills(options);
    const original = await readCatalog(catalogPath);
    await expect(
      archiveCatalogSkills({ ...options, dryRun: false, planToken: preview.planToken }),
    ).rejects.toMatchObject({ code: "E_PATH" });
    expect(await readCatalog(catalogPath)).toEqual(original);
    expect((await archiveCatalogSkills(options)).planToken).toBe(preview.planToken);
    await archiveCatalogSkills({ ...options, dryRun: false, planToken: preview.planToken });
    expect((await history.readHistory(options.historyPath)).map((event) => event.action)).toEqual([
      "archive",
    ]);
  } finally {
    append.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
