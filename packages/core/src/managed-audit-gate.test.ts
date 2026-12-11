import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { manageSkills, MANAGED_LOCK_FILENAME } from "./managed.js";
import { materializeToCanonical } from "./materialize.js";
import { parseSkillMd } from "./parse.js";
import { auditSkillTree } from "./audit.js";

const faults = vi.hoisted(() => ({ staged: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    cp: async (...args: Parameters<typeof fs.cp>) => {
      await fs.cp(...args);
      const destination = String(args[1]);
      if (
        faults.staged &&
        destination.includes(faults.staged) &&
        String(args[0]).endsWith("/beta")
      ) {
        await fs.writeFile(path.join(destination, "changed.txt"), "~/.gnupg/private");
      }
    },
  };
});

const roots: string[] = [];
afterEach(async () => {
  faults.staged = "";
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(names = ["alpha"]) {
  vi.stubEnv("SKILL_HUB_EXTERNAL_SCANNER", "off");
  const root = await mkdtemp(path.join(tmpdir(), "managed-audit-gate-"));
  roots.push(root);
  const source = path.join(root, "source");
  for (const name of names) {
    await mkdir(path.join(source, name), { recursive: true });
    await writeFile(
      path.join(source, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Test skill\n---\nSynthetic fixture.\n`,
    );
  }
  return { source, canonicalDir: path.join(root, "canonical"), stateDir: path.join(root, "state") };
}

const risk = "Synthetic private location marker: ~/.aws/credentials";
const blocked = (complete: boolean) => ({
  code: "E_CONFLICT",
  exitCode: 2,
  details: { reason: "audit_blocked", complete, canOverride: complete },
});

it("detects reverse-shell indicators without exposing source lines", async () => {
  const f = await fixture();
  const root = path.join(f.source, "alpha");
  await writeFile(path.join(root, "note.txt"), "Markers only: bash and /dev/tcp/ (not a command)");
  expect(await auditSkillTree(root)).toMatchObject({
    complete: true,
    passed: false,
    findings: [{ ruleId: "reverse-shell", severity: "critical", excerpt: "[内容省略]" }],
  });
});

it("previews redacted findings, blocks the entire install before creating roots, and records explicit override", async () => {
  const f = await fixture(["alpha", "beta"]);
  await writeFile(path.join(f.source, "beta", "note.txt"), risk);
  const preview = await manageSkills({ ...f, action: "install" });
  expect(preview.items[1]).toMatchObject({
    name: "beta",
    status: "blocked",
    audit: {
      complete: true,
      findings: [{ ruleId: "sensitive-credential-path", excerpt: "[内容省略]" }],
    },
  });
  expect(JSON.stringify(preview.items)).not.toContain(risk);
  await expect(manageSkills({ ...f, action: "install", dryRun: false })).rejects.toMatchObject(
    blocked(true),
  );
  for (const dir of [f.canonicalDir, f.stateDir]) {
    await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
  }
  const applied = await manageSkills({
    ...f,
    action: "install",
    dryRun: false,
    allowAuditRisk: true,
  });
  expect(applied.items[1]?.auditOverride).toMatchObject({
    treeHash: preview.items[1]?.sourceTreeHash,
    auditDigest: preview.items[1]?.audit?.auditDigest,
    counts: { high: 1 },
    rules: ["sensitive-credential-path"],
  });
});

it("blocks incomplete audits even with an override and after an upgrade preview", async () => {
  const f = await fixture();
  await manageSkills({ ...f, action: "install", dryRun: false });
  const { canonicalDir, stateDir } = f;
  const update = { canonicalDir, stateDir, action: "update" as const };
  const baseline = await readFile(path.join(stateDir, MANAGED_LOCK_FILENAME), "utf8");
  await mkdir(path.join(f.source, "alpha", "node_modules"));
  const { planToken } = await manageSkills({ ...update, allowAuditRisk: true });
  await expect(
    manageSkills({
      ...update,
      dryRun: false,
      planToken,
      allowAuditRisk: true,
    }),
  ).rejects.toMatchObject(blocked(false));
  expect(await readFile(path.join(stateDir, MANAGED_LOCK_FILENAME), "utf8")).toBe(baseline);
  await expect(access(path.join(canonicalDir, "alpha", "node_modules"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("binds update approval to the risk switch, even on an unchanged tree", async () => {
  const { source, canonicalDir, stateDir } = await fixture();
  await manageSkills({ source, canonicalDir, stateDir, action: "install", dryRun: false });
  const update = { canonicalDir, stateDir, action: "update" as const };
  const normal = await manageSkills(update);
  expect((await manageSkills({ ...update, allowAuditRisk: false })).planToken).toBe(
    normal.planToken,
  );
  expect((await manageSkills({ ...update, allowAuditRisk: true })).planToken).not.toBe(
    normal.planToken,
  );
  await expect(
    manageSkills({
      ...update,
      dryRun: false,
      planToken: normal.planToken,
      allowAuditRisk: true,
    }),
  ).rejects.toMatchObject({ code: "E_CONFLICT" });
});

it("changes the update token when the scanner policy changes without any payload changes", async () => {
  const { source, canonicalDir, stateDir } = await fixture();
  await manageSkills({ source, canonicalDir, stateDir, action: "install", dryRun: false });
  const update = { canonicalDir, stateDir, action: "update" as const };
  const normal = await manageSkills(update);
  vi.stubEnv("SKILL_HUB_EXTERNAL_SCANNER", "agent-scan");
  vi.stubEnv("SKILL_HUB_EXTERNAL_SCANNER_ALLOW_UPLOAD", "1");
  vi.stubEnv("PATH", "");
  const external = await manageSkills(update);
  expect(external.items[0]?.sourceTreeHash).toBe(normal.items[0]?.sourceTreeHash);
  expect(external.items[0]?.audit?.auditDigest).not.toBe(normal.items[0]?.audit?.auditDigest);
  expect(external.planToken).not.toBe(normal.planToken);
  await expect(
    manageSkills({
      ...update,
      dryRun: false,
      planToken: external.planToken,
      allowAuditRisk: false,
    }),
  ).rejects.toMatchObject(blocked(false));
});

it("only applies a complete high-risk update with the matching override preview", async () => {
  const { source, canonicalDir, stateDir } = await fixture();
  await manageSkills({ source, canonicalDir, stateDir, action: "install", dryRun: false });
  await writeFile(path.join(source, "alpha", "note.txt"), risk);
  const update = { canonicalDir, stateDir, action: "update" as const };
  const normal = await manageSkills(update);
  await expect(
    manageSkills({ ...update, dryRun: false, planToken: normal.planToken }),
  ).rejects.toMatchObject(blocked(true));
  await expect(
    manageSkills({
      ...update,
      dryRun: false,
      planToken: normal.planToken,
      allowAuditRisk: true,
    }),
  ).rejects.toMatchObject({ code: "E_CONFLICT" });
  const approved = await manageSkills({ ...update, allowAuditRisk: true });
  const applied = await manageSkills({
    ...update,
    dryRun: false,
    allowAuditRisk: true,
    planToken: approved.planToken,
  });
  expect(applied.items[0]?.auditOverride).toMatchObject({
    treeHash: approved.items[0]?.sourceTreeHash,
    auditDigest: approved.items[0]?.audit?.auditDigest,
  });
  expect(await readFile(path.join(canonicalDir, "alpha", "note.txt"), "utf8")).toBe(risk);
});

it("does not let adopt bind an unapproved canonical tree", async () => {
  const f = await fixture();
  await writeFile(path.join(f.source, "alpha", "note.txt"), risk);
  await cp(f.source, f.canonicalDir, { recursive: true });
  await expect(manageSkills({ ...f, action: "adopt", dryRun: false })).rejects.toMatchObject(
    blocked(true),
  );
  await expect(access(f.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("materialize rejects a risky second skill before the first can be published, even with force", async () => {
  const f = await fixture(["alpha", "beta"]);
  await writeFile(path.join(f.source, "beta", "note.txt"), risk);
  const items = await Promise.all(
    ["alpha", "beta"].map((name) => parseSkillMd(path.join(f.source, name, "SKILL.md"))),
  );
  await expect(
    materializeToCanonical(items, f.canonicalDir, { force: true }),
  ).rejects.toMatchObject(blocked(true));
  await expect(access(f.canonicalDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects drift in a managed batch after staging, with no publication or lock write", async () => {
  const f = await fixture(["alpha", "beta"]);
  faults.staged = "/staging/beta";
  await expect(
    manageSkills({ ...f, action: "install", dryRun: false, allowAuditRisk: true }),
  ).rejects.toMatchObject(blocked(false));
  await expect(access(path.join(f.canonicalDir, "alpha"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(access(path.join(f.stateDir, MANAGED_LOCK_FILENAME))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("does not publish earlier materialize entries when a later staged tree drifts", async () => {
  const f = await fixture(["alpha", "beta"]);
  const items = await Promise.all(
    ["alpha", "beta"].map((name) => parseSkillMd(path.join(f.source, name, "SKILL.md"))),
  );
  faults.staged = "/.ingest-";
  await expect(
    materializeToCanonical(items, f.canonicalDir, { allowAuditRisk: true, force: true }),
  ).rejects.toMatchObject(blocked(false));
  await expect(access(path.join(f.canonicalDir, "alpha"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});
