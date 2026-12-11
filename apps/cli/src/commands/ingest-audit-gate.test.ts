import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { hashSkillTree, readCatalog } from "@skill-hub/core";
import { afterEach, expect, it, vi } from "vitest";
import { runIngest } from "./ingest.js";
import { runManage } from "./manage.js";

const fault = vi.hoisted(() => ({ mutate: undefined as (() => Promise<void>) | undefined }));
vi.mock("@skill-hub/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@skill-hub/core")>();
  const updateCatalog: typeof core.updateCatalog = (file, update, afterCommit) =>
    core.updateCatalog(
      file,
      async (catalog, exists) => {
        await fault.mutate?.();
        return update(catalog, exists);
      },
      afterCommit,
    );
  return { ...core, updateCatalog };
});

const roots: string[] = [];
afterEach(async () => {
  fault.mutate = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "ingest-audit-gate-"));
  roots.push(root);
  const hub = path.join(root, "hub");
  const source = path.join(root, "alpha");
  await mkdir(source);
  await writeFile(
    path.join(source, "SKILL.md"),
    "---\nname: alpha\ndescription: Synthetic fixture\n---\nFixture body.\n",
  );
  await writeFile(path.join(source, "note.txt"), "Private fixture evidence: ~/.ssh/id_example");
  vi.stubEnv("SKILL_HUB_HOME", hub);
  vi.stubEnv("SKILL_HUB_CONFIG", "");
  vi.stubEnv("SKILL_HUB_EXTERNAL_SCANNER", "off");
  vi.spyOn(console, "log").mockImplementation(() => {});
  return { hub, source };
}

it.each([true, false])(
  "blocks ingest with materialize=%s before catalog or history writes",
  async (materialize) => {
    const { hub, source } = await fixture();
    await expect(
      runIngest({
        json: true,
        sources: [source],
        dryRun: false,
        conflictMode: "report",
        materialize,
        forceMaterialize: true,
      }),
    ).rejects.toMatchObject({
      code: "E_CONFLICT",
      exitCode: 2,
      details: { reason: "audit_blocked", complete: true, canOverride: true },
    });
    await expect(access(hub)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each([true, false])(
  "records the exact override applied on ingest with materialize=%s",
  async (materialize) => {
    const { hub, source } = await fixture();
    const options = { json: true, sources: [source], conflictMode: "report" as const, materialize };
    expect(await runIngest({ ...options, dryRun: true })).toBe(2);
    await expect(access(hub)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await runIngest({ ...options, dryRun: false, allowAuditRisk: true })).toBe(0);
    const catalog = await readCatalog(path.join(hub, "catalog.json"));
    expect(catalog.skills.alpha?.path).toBe(
      materialize ? path.join(hub, "skills", "alpha") : source,
    );
    const raw = await readFile(path.join(hub, "history.jsonl"), "utf8");
    expect(raw).not.toContain("Private fixture evidence");
    expect(JSON.parse(raw.trim())).toMatchObject({
      detail: {
        auditOverride: {
          treeHash: await hashSkillTree(source),
          auditDigest: expect.stringMatching(/^sha256:/),
          counts: { high: 1 },
          rules: ["sensitive-credential-path"],
        },
      },
    });
  },
);

it("refuses incomplete no-materialize registration even with risk acceptance", async () => {
  const { hub, source } = await fixture();
  await mkdir(path.join(source, "node_modules"));
  await expect(
    runIngest({
      json: true,
      sources: [source],
      dryRun: false,
      conflictMode: "report",
      materialize: false,
      allowAuditRisk: true,
    }),
  ).rejects.toMatchObject({
    code: "E_CONFLICT",
    exitCode: 2,
    details: { reason: "audit_blocked", complete: false, canOverride: false },
  });
  await expect(access(hub)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses bytes changed after preflight while registering under the catalog lock", async () => {
  const { hub, source } = await fixture();
  fault.mutate = () => writeFile(path.join(source, "new.txt"), "Late edit");
  await expect(
    runIngest({
      json: true,
      sources: [source],
      dryRun: false,
      conflictMode: "report",
      materialize: false,
      allowAuditRisk: true,
    }),
  ).rejects.toMatchObject({
    code: "E_CONFLICT",
    exitCode: 2,
    details: { reason: "audit_blocked", complete: false, canOverride: false },
  });
  for (const file of ["catalog.json", "catalog.json.lock", "history.jsonl"])
    await expect(access(path.join(hub, file))).rejects.toMatchObject({ code: "ENOENT" });
});

it("records managed override receipts in the lifecycle history", async () => {
  const { hub, source } = await fixture();
  expect(
    await runManage({
      action: "install",
      source,
      json: true,
      apply: true,
      yes: true,
      dryRun: false,
      allowAuditRisk: true,
    }),
  ).toBe(0);
  const raw = await readFile(path.join(hub, "history.jsonl"), "utf8");
  const history = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(history).toContainEqual(
    expect.objectContaining({
      name: "alpha",
      action: "install",
      detail: expect.objectContaining({
        auditOverride: expect.objectContaining({
          treeHash: await hashSkillTree(source),
          rules: ["sensitive-credential-path"],
        }),
      }),
    }),
  );
});
