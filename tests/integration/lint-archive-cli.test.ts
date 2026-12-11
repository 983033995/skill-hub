import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { archiveCatalogSkills, readCatalog, readHistory } from "@skill-hub/core";
import * as router from "@skill-hub/router";
import {
  loadHubSkills,
  skillContextCost,
  skillSearch,
  skillUsageOverview,
} from "@skill-hub/router";
import { expect, it, vi } from "vitest";
import { runArchive } from "../../apps/cli/src/commands/archive.js";
import { runIndex } from "../../apps/cli/src/commands/index-cmd.js";

const cli = fileURLToPath(new URL("../../apps/cli/dist/index.js", import.meta.url));
const run = promisify(execFile);

it("keeps archive state through managed update, ingest and index; requires a matching plan to restore", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-lint-archive-cli-"));
  try {
    const home = path.join(root, "hub");
    const source = path.join(root, "source", "alpha");
    const canonical = path.join(home, "skills");
    const indexDir = path.join(home, "index");
    const catalogPath = path.join(home, "catalog.json");
    const configPath = path.join(root, "config.yaml");
    const env = {
      ...process.env,
      SKILL_HUB_HOME: home,
      SKILL_HUB_USAGE_LOG: "",
      SKILL_HUB_BM25_KEYWORDS: "",
    };
    const call = async (args: string[], code = 0) => {
      try {
        const { stdout } = await run(
          process.execPath,
          [cli, "--json", "--config", configPath, ...args],
          { env },
        );
        expect(code).toBe(0);
        return JSON.parse(stdout);
      } catch (error) {
        const failure = error as { code: number | string; stdout: string };
        expect(failure.code).toBe(code);
        return JSON.parse(failure.stdout);
      }
    };
    const payload =
      "---\nname: alpha\ndescription: Use when merging gazelle PDFs\n---\nbody [missing](missing.md)\n";
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "SKILL.md"), payload);
    await writeFile(
      configPath,
      "version: 1\ncanonical_dir: " +
        canonical +
        "\nindex_dir: " +
        indexDir +
        "\nbackup_dir: " +
        path.join(home, "backups") +
        "\nagents: []\n",
    );
    await call(["install", source, "--apply", "--yes"]);
    await mkdir(path.join(canonical, "broken"));
    await writeFile(path.join(canonical, "broken", "SKILL.md"), "---\nname: broken\n---\nbody");
    expect(await call(["lint", "broken", "--fail-on", "error"], 2)).toMatchObject({
      items: [{ name: "broken", findings: [{ code: "L002" }] }],
    });
    await rm(path.join(canonical, "broken"), { recursive: true });
    expect(await call(["lint", "alpha", "--fail-on", "warning"], 2)).toMatchObject({
      summary: { error: 0, warning: 1 },
    });
    expect(await call(["stale"])).toMatchObject({
      days: 42,
      neverRead: { status: "unknown", items: null },
      rarelyRead: { status: "unknown", items: null },
    });
    const original = await readFile(catalogPath, "utf8");
    const originalHubFiles = await readdir(home);
    const plan = await call(["archive", "alpha"]);
    expect(plan).toMatchObject({ dryRun: true, indexUpdated: false, changed: 1 });
    expect(await readFile(catalogPath, "utf8")).toBe(original);
    expect(await readdir(home)).toEqual(originalHubFiles);
    expect(await call(["archive", "alpha", "--apply"], 3)).toMatchObject({ code: "E_CONFIG" });
    expect(
      await call(["archive", "alpha", "--apply", "--yes", "--plan-token", "wrong"], 2),
    ).toMatchObject({ code: "E_CONFLICT" });
    await call(["archive", "alpha", "--apply", "--yes", "--plan-token", plan.planToken]);
    expect(await readFile(path.join(canonical, "alpha", "SKILL.md"), "utf8")).toBe(payload);
    const artifact = async () =>
      JSON.parse(await readFile(path.join(indexDir, "bm25.json"), "utf8"));
    expect((await artifact()).docs).toEqual([]);
    expect(await call(["route", "gazelle"])).toMatchObject({ index_fresh: true, results: [] });

    const opts = { catalogPath, configPath };
    expect((await loadHubSkills(opts)).skills).toEqual([]);
    expect(
      (await skillSearch({ ...opts, query: "gazelle", includeArchived: true })).results,
    ).toMatchObject([{ name: "alpha", provenance: { status: "archived" } }]);
    expect((await skillContextCost(opts)).items).toEqual([]);
    expect((await skillContextCost({ ...opts, includeArchived: true })).items).toMatchObject([
      { name: "alpha", errorCode: null },
    ]);
    expect((await skillUsageOverview(opts)).catalogTotal).toBe(0);
    expect((await skillUsageOverview({ ...opts, includeArchived: true })).catalogTotal).toBe(1);

    await writeFile(path.join(source, "SKILL.md"), payload + "updated");
    const update = await call(["update", "alpha"]);
    await call(["update", "alpha", "--apply", "--yes", "--plan-token", update.planToken]);
    expect((await readCatalog(catalogPath)).skills.alpha?.provenance?.status).toBe("archived");
    expect((await artifact()).docs).toEqual([]);
    await call(["ingest", "--sources", path.dirname(source)]);
    expect((await readCatalog(catalogPath)).skills.alpha?.provenance?.status).toBe("archived");
    await call(["index", "--rebuild"]);
    expect((await readCatalog(catalogPath)).skills.alpha?.provenance?.status).toBe("archived");
    await rename(canonical, path.join(root, "absent-canonical"));
    expect(await call(["index"])).toMatchObject({ skillCount: 0 });
    expect((await artifact()).docs).toEqual([]);
    await rename(path.join(root, "absent-canonical"), canonical);
    expect((await artifact()).docs).toEqual([]);

    const unarchive = await call(["unarchive", "alpha"]);
    await call(["unarchive", "alpha", "--apply", "--yes", "--plan-token", unarchive.planToken]);
    expect(await call(["route", "gazelle"])).toMatchObject({
      index_fresh: true,
      results: [{ name: "alpha", provenance: { status: "active" } }],
    });
    const events = await readHistory(path.join(home, "history.jsonl"));
    expect(
      events.filter(({ action }) => action === "archive" || action === "unarchive"),
    ).toMatchObject([
      { type: "archive", action: "archive", name: "alpha" },
      { type: "archive", action: "unarchive", name: "alpha" },
    ]);

    // Archive metadata and publish an empty index even when the file is already missing.
    await rename(path.join(canonical, "alpha"), path.join(root, "already-absent"));
    const missing = await call(["archive", "alpha"]);
    const oldIndex = path.join(root, "old-index");
    await rename(indexDir, oldIndex);
    await writeFile(indexDir, "blocked");
    expect(
      await call(["archive", "alpha", "--apply", "--yes", "--plan-token", missing.planToken], 1),
    ).toMatchObject({ code: "E_INDEX", details: { changed: 1 } });
    expect((await readCatalog(catalogPath)).skills.alpha?.provenance?.status).toBe("archived");
    await rm(indexDir);
    await rename(oldIndex, indexDir);
    expect(await call(["route", "gazelle"])).toMatchObject({ index_fresh: false, results: [] });
    const retry = await call(["archive", "alpha"]);
    expect(
      await call(["archive", "alpha", "--apply", "--yes", "--plan-token", retry.planToken]),
    ).toMatchObject({ changed: 0, indexUpdated: true });
    expect((await artifact()).docs).toEqual([]);
    expect(await readFile(path.join(root, "already-absent", "SKILL.md"), "utf8")).toBe(
      payload + "updated",
    );
    await call(["index", "--rebuild"]);
    expect((await readCatalog(catalogPath)).skills.alpha?.provenance?.status).toBe("archived");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it.each([false, true])("serializes index publication and archive (rebuild=%s)", async (rebuild) => {
  const home = await mkdtemp(path.join(tmpdir(), "hub-archive-index-lock-"));
  const canonical = path.join(home, "skills");
  const indexDir = path.join(home, "index");
  const catalogPath = path.join(home, "catalog.json");
  const historyPath = path.join(home, "history.jsonl");
  const configPath = path.join(home, "config.yaml");
  try {
    vi.stubEnv("SKILL_HUB_HOME", home);
    await mkdir(path.join(canonical, "alpha"), { recursive: true });
    await writeFile(
      path.join(canonical, "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Use when merging PDFs\n---\nbody\n",
    );
    await writeFile(
      configPath,
      `version: 1\ncanonical_dir: ${canonical}\nindex_dir: ${indexDir}\nagents: []\n`,
    );
    const index = { json: true, quiet: true, configPath };
    await runIndex({ ...index, rebuild: true });
    const archive = { catalogPath, historyPath, names: ["alpha"] };
    const firstPlan = await archiveCatalogSkills(archive);
    const publish = router.writeActiveBm25Index;
    async function duringPublication(
      start: () => Promise<unknown>,
      attempt: () => Promise<unknown>,
    ) {
      let started!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const spy = vi
        .spyOn(router, "writeActiveBm25Index")
        .mockImplementationOnce(async (...args) => {
          started();
          await barrier;
          return publish(...args);
        });
      const running = start();
      try {
        await Promise.race([
          entered,
          running.then(() => {
            throw new Error("Publisher was not called");
          }),
        ]);
        await expect(attempt()).rejects.toMatchObject({ code: "E_CONFLICT" });
      } finally {
        release();
        try {
          await running;
        } finally {
          spy.mockRestore();
        }
      }
    }

    await duringPublication(
      () => runIndex({ ...index, rebuild }),
      () => archiveCatalogSkills({ ...archive, dryRun: false, planToken: firstPlan.planToken }),
    );
    expect((await readCatalog(catalogPath)).skills.alpha?.provenance?.status).not.toBe("archived");
    const latest = await archiveCatalogSkills(archive);
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await duringPublication(
        () =>
          runArchive({
            action: "archive",
            names: archive.names,
            apply: true,
            yes: true,
            configPath,
            json: true,
            planToken: latest.planToken,
          }),
        () => runIndex({ ...index, rebuild }),
      );
    } finally {
      print.mockRestore();
    }
    await runIndex({ ...index, rebuild });
    expect((await readCatalog(catalogPath)).skills.alpha?.provenance?.status).toBe("archived");
    expect(JSON.parse(await readFile(path.join(indexDir, "bm25.json"), "utf8")).docs).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
