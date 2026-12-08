import { execFile } from "node:child_process";
import {
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildCatalog,
  hashSkillTree,
  parseSkillMd,
  sha256Content,
  validateReportName,
  writeCatalog,
} from "@skill-hub/core";

const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL("../../apps/cli/dist/index.js", import.meta.url));
let root: string;
let home: string;
let canonical: string;
let upstream: string;
let agent: string;
let lockedHash: string;
let lockPath: string;

async function snapshot(file: string): Promise<unknown> {
  const st = await lstat(file);
  if (st.isSymbolicLink()) return [file, await readlink(file)];
  if (st.isDirectory())
    return Promise.all((await readdir(file)).sort().map((name) => snapshot(path.join(file, name))));
  return [file, await readFile(file, "utf8")];
}

async function cli(args: string[], json = true, nodeArgs: string[] = []) {
  const env = {
    ...process.env,
    HOME: root,
    SKILL_HUB_HOME: home,
    SKILL_HUB_CONFIG: "",
    SKILL_HUB_USAGE_LOG: path.join(root, "usage.jsonl"),
    PATH: path.join(root, "bin"),
  };
  try {
    const run = await exec(
      process.execPath,
      [...nodeArgs, cliPath, "source-report", ...args, ...(json ? ["--json"] : [])],
      { env, timeout: 10000 },
    );
    return { code: 0, data: json ? JSON.parse(run.stdout) : run.stdout };
  } catch (err) {
    const error = err as { code: number; stdout: string };
    return { code: error.code, data: json ? JSON.parse(error.stdout) : error.stdout };
  }
}

// Each scenario starts several real Node CLI processes (each has its own 10s timeout).
describe("compiled source-report CLI", { timeout: 30_000 }, () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "hub-source-report-")));
    home = path.join(root, "hub");
    canonical = path.join(home, "skills", "demo");
    upstream = path.join(root, "upstream", "demo");
    agent = path.join(root, "agent");
    await mkdir(canonical, { recursive: true });
    await writeFile(
      path.join(canonical, "SKILL.md"),
      "---\nname: demo\ndescription: fixture\n---\nPRIVATE FIXTURE BODY\n",
    );
    await writeFile(path.join(canonical, "attachment"), "v1");
    await cp(canonical, upstream, { recursive: true });
    await mkdir(agent);
    await mkdir(path.join(root, "bin"));
    // A mistaken Git probe leaves evidence without making a network connection.
    const git = path.join(root, "bin", "git");
    await writeFile(git, '#!/bin/sh\necho invoked > "$HOME/git-invoked"\nexit 1\n');
    await chmod(git, 0o755);
    await writeFile(
      path.join(home, "config.yaml"),
      `version: 1\ncanonical_dir: ${home}/skills\nindex_dir: ${home}/index\nbackup_dir: ${home}/backups\nagents:\n  - id: example\n    skills_dir: ${agent}\n    enabled: true\nsources:\n  - id: fixture\n    path: ${root}/copies\n    enabled: true\n    scope: project\n`,
    );
    await writeCatalog(
      path.join(home, "catalog.json"),
      buildCatalog([await parseSkillMd(path.join(canonical, "SKILL.md"))]),
    );
    lockedHash = await hashSkillTree(canonical);
    lockPath = path.join(home, "managed-lock.json");
    await writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          demo: {
            type: "local",
            path: path.dirname(upstream),
            subpath: "demo",
            treeHash: lockedHash,
          },
        },
      }),
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("separates runtime, agent copies, local edits and upstream loss without writing state", async () => {
    await cp(canonical, path.join(agent, "demo"), { recursive: true });
    await writeFile(path.join(agent, "demo", "attachment"), "separate agent edit");
    await mkdir(path.join(root, "copies"));
    await symlink(canonical, path.join(root, "copies", "demo"));
    await symlink(path.join(root, "dangling"), path.join(agent, "unrelated"));
    let report = await cli(["demo"]);
    expect(report).toMatchObject({
      code: 0,
      data: {
        runtime: { readable: true, actual: path.join(canonical, "SKILL.md") },
        copies: { conflict: true },
        managed: {
          localStatus: "clean",
          lockStatus: "present",
          upstreamStatus: "unchanged",
          applyBlocked: false,
        },
      },
    });
    expect(report.data.copies.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "hub_link", role: "source" })]),
    );
    await writeFile(path.join(canonical, "attachment"), "my edit");
    await writeFile(path.join(upstream, "attachment"), "upstream edit");
    expect(await cli(["demo"])).toMatchObject({
      data: {
        managed: {
          localStatus: "modified",
          upstreamStatus: "changed",
          updateAvailable: true,
          applyBlocked: true,
        },
      },
    });
    await rm(upstream, { recursive: true });
    const before = await snapshot(root);
    report = await cli(["demo"]);
    expect(report).toMatchObject({
      code: 3,
      data: {
        runtime: { readable: true },
        managed: {
          localStatus: "modified",
          sourceAvailability: "missing",
          upstreamStatus: "unknown",
          updateAvailable: null,
          applyBlocked: true,
        },
        nextSteps: expect.arrayContaining([expect.stringContaining("migrate-source")]),
      },
    });
    const human = await cli(["demo"], false);
    expect(human.data).toContain("上游内容: unknown");
    expect(human.data).not.toContain("PRIVATE FIXTURE BODY");
    expect(JSON.stringify(report.data)).not.toContain("PRIVATE FIXTURE BODY");
    expect(await snapshot(root)).toEqual(before);
  });

  it("leaves Git unchecked and the external tree unknown even with an identical manifest", async () => {
    await symlink(upstream, path.join(agent, "demo"));
    await writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          demo: {
            type: "github",
            url: "https://github.com/synthetic/fixture.git",
            ref: "main",
            commit: "a".repeat(40),
            subpath: ".",
            treeHash: lockedHash,
          },
        },
      }),
    );
    const before = await snapshot(root);
    const result = await cli(["demo"]);
    expect(result).toMatchObject({
      code: 0,
      data: {
        copies: {
          conflict: null,
          items: expect.arrayContaining([
            expect.objectContaining({ status: "external_link", actual: upstream }),
          ]),
        },
        managed: {
          localStatus: "clean",
          upstreamStatus: "unknown",
          updateAvailable: null,
          applyBlocked: true,
        },
      },
    });
    expect(await snapshot(root)).toEqual(before);
  });

  it("reports different same-name manifests across external links without walking their trees", async () => {
    const outside = path.join(root, "outside");
    const a = path.join(outside, "a");
    const b = path.join(outside, "b");
    await cp(canonical, a, { recursive: true });
    await cp(canonical, b, { recursive: true });
    const original = await readFile(path.join(canonical, "SKILL.md"), "utf8");
    await writeFile(
      path.join(b, "SKILL.md"),
      original.replace("PRIVATE FIXTURE BODY", "other body"),
    );
    await writeFile(path.join(b, "attachment"), "different attachment");
    await mkdir(path.join(root, "copies"));
    await symlink(a, path.join(agent, "demo"));
    await symlink(b, path.join(root, "copies", "demo"));
    await rm(upstream, { recursive: true });

    // Record any attempted external directory listing even if the CLI catches its failure.
    const guard = path.join(root, "guard.cjs");
    await writeFile(
      guard,
      `const fs = require("node:fs");
const original = fs.promises.readdir;
fs.promises.readdir = async function (dir, ...args) {
  const real = fs.realpathSync(dir);
  if (real.startsWith(${JSON.stringify(outside + path.sep)})) {
    fs.writeFileSync(${JSON.stringify(path.join(root, "unexpected-directory-list"))}, real);
    throw Error("unexpected directory traversal");
  }
  return original.call(this, dir, ...args);
};
require("node:module").syncBuiltinESMExports();`,
    );
    const nodeArgs = ["--require", guard];
    const before = await snapshot(root);
    const result = await cli(["demo"], true, nodeArgs);
    expect(result).toMatchObject({
      code: 3,
      data: {
        runtime: { readable: true },
        copies: { conflict: true, conflictBasis: "SKILL.md" },
        managed: { localStatus: "clean", sourceAvailability: "missing", applyBlocked: true },
      },
    });
    const byRole = (role: string) =>
      result.data.copies.items.find((item: { role: string }) => item.role === role);
    expect(byRole("agent")).toMatchObject({
      status: "external_link",
      actual: a,
      manifestHash: result.data.runtime.hash,
    });
    expect(byRole("source")).toMatchObject({
      status: "external_link",
      actual: b,
      manifestHash: expect.stringMatching(/^sha256:/),
    });
    expect(byRole("source").manifestHash).not.toBe(byRole("agent").manifestHash);
    expect(byRole("source").treeHash).toBeUndefined();
    const human = (await cli(["demo"], false, nodeArgs)).data;
    expect(human).toContain("同名副本冲突=true（SKILL.md 文件内容不同）");
    expect(human).toContain(`${b}  SKILL.md 与基准不同`);
    expect(human).not.toContain("other body");
    expect(await snapshot(root)).toEqual(before);

    await writeFile(path.join(b, "SKILL.md"), original);
    // A catalog path may independently resolve directly to the same external directory.
    await writeCatalog(
      path.join(home, "catalog.json"),
      buildCatalog([await parseSkillMd(path.join(b, "SKILL.md"))]),
    );
    const equal = await cli(["demo"], true, nodeArgs);
    expect(equal.data).toMatchObject({
      copies: { conflict: null, conflictBasis: null },
      nextSteps: expect.arrayContaining([expect.stringContaining("不能证明附件一致")]),
    });
    await expect(lstat(path.join(root, "unexpected-directory-list"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each(["wrong name", "missing name", "symlink", "oversize", "directory"])(
    "does not infer external conflict from an ineligible manifest: %s",
    async (kind) => {
      const outside = path.join(root, "outside", "demo");
      await mkdir(outside, { recursive: true });
      await symlink(outside, path.join(agent, "demo"));
      const file = path.join(outside, "SKILL.md");
      const text = "---\nname: demo\ndescription: fixture\n---\nDIFFERENT\n";
      if (kind === "symlink") await symlink(path.join(upstream, "SKILL.md"), file);
      else if (kind === "directory") await mkdir(file);
      else
        await writeFile(
          file,
          kind === "wrong name"
            ? text.replace("name: demo", "name: other")
            : kind === "missing name"
              ? text.replace("name: demo\n", "")
              : text.padEnd(1024 * 1024 + 1, "a"),
        );
      const result = await cli(["demo"]);
      expect(result.data.copies).toMatchObject({ conflict: null, conflictBasis: null });
      const item = result.data.copies.items.find((i: { role: string }) => i.role === "agent");
      expect(item).toMatchObject({ status: "external_link", issue: expect.any(String) });
      expect(item.manifestHash).toBeUndefined();
      expect(JSON.stringify(result.data)).not.toContain("DIFFERENT");
    },
  );

  it("uses the recorded runtime path, retains lock evidence for unreadable skills and distinguishes absent locks", async () => {
    await cp(canonical, path.join(root, "recorded"), { recursive: true });
    const meta = await parseSkillMd(path.join(root, "recorded", "SKILL.md"));
    await writeCatalog(path.join(home, "catalog.json"), buildCatalog([meta]));
    await rm(canonical, { recursive: true });
    expect(await cli(["demo"])).toMatchObject({
      data: {
        runtime: { readable: true, path: meta.path },
        managed: { localStatus: "missing", applyBlocked: true },
      },
    });
    await rm(meta.path, { recursive: true });
    expect(await cli(["demo"])).toMatchObject({
      code: 3,
      data: {
        runtime: { readable: false, path: meta.path },
        managed: { lockStatus: "present", upstreamStatus: "unchanged" },
      },
    });
    await writeFile(lockPath, "{broken");
    expect(await cli(["demo"])).toMatchObject({
      code: 3,
      data: { managed: { lockStatus: "unknown", applyBlocked: true } },
    });
    await rm(lockPath);
    expect(await cli(["unknown"])).toMatchObject({
      code: 1,
      data: {
        runtime: { readable: false },
        copies: { conflict: null },
        managed: { lockStatus: "unmanaged", updateAvailable: null },
      },
    });
  });

  it("reports a clean target and rejects write flags, unsafe names and multiple targets", async () => {
    expect(await cli(["demo"])).toMatchObject({
      code: 0,
      data: {
        copies: { conflict: false },
        managed: { sourceAvailability: "present", updateAvailable: false, applyBlocked: false },
      },
    });
    for (const args of [
      [],
      ["demo", "other"],
      ["demo,other"],
      ["../demo"],
      ["---"],
      ["demo", "--apply"],
      ["demo", "--catalog"],
    ]) {
      expect(await cli(args)).toMatchObject({ code: 3, data: { code: "E_CONFIG" } });
    }
    expect(() => validateReportName("---")).toThrowError(
      expect.objectContaining({ code: "E_CONFIG" }),
    );
  });

  it("blocks update precheck when another lock entry is malformed and recovers once fixed", async () => {
    await writeFile(path.join(upstream, "attachment"), "v2");
    const validLock = JSON.parse(await readFile(lockPath, "utf8"));

    // 1. Target entry is valid and clean while a sibling entry is malformed: preserve target diagnostics but block update.
    await writeFile(
      lockPath,
      JSON.stringify({
        ...validLock,
        skills: { ...validLock.skills, other: { type: "malformed sibling" } },
      }),
    );
    const siblingBroken = await cli(["demo"]);
    expect(siblingBroken).toMatchObject({
      code: 3,
      data: {
        managed: {
          lockStatus: "present",
          lockValid: false,
          localStatus: "clean",
          upstreamStatus: "changed",
          updateAvailable: true,
          applyBlocked: true,
        },
        nextSteps: expect.arrayContaining([expect.stringContaining("managed lock")]),
      },
    });
    expect(siblingBroken.data.nextSteps.join("\n")).not.toContain("update demo");

    // 2. Target entry itself is malformed: lockStatus is unknown and update is blocked.
    await writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: { demo: { type: "malformed target" } },
      }),
    );
    expect(await cli(["demo"])).toMatchObject({
      code: 3,
      data: {
        managed: {
          lockStatus: "unknown",
          lockValid: false,
          source: null,
          localStatus: "unknown",
          applyBlocked: true,
        },
      },
    });

    // 3. Whole lock recovered: update is unblocked and update preview is suggested.
    await writeFile(lockPath, JSON.stringify(validLock));
    expect(await cli(["demo"])).toMatchObject({
      code: 0,
      data: {
        managed: {
          lockStatus: "present",
          lockValid: true,
          localStatus: "clean",
          upstreamStatus: "changed",
          updateAvailable: true,
          applyBlocked: false,
          issues: [],
        },
        nextSteps: expect.arrayContaining([expect.stringContaining("update demo")]),
      },
    });

    // 4. Replacing the lock mid-flight cannot mix old target state with a new empty lock.
    const swapHook = path.join(root, "swap-lock.cjs");
    await writeFile(
      swapHook,
      `const fs = require("node:fs");
const path = require("node:path");
const target = ${JSON.stringify(lockPath)};
let opens = 0;
const origOpen = fs.promises.open;
fs.promises.open = async function (p, ...args) {
  const handle = await origOpen.call(this, p, ...args);
  if (path.resolve(String(p)) === target) {
    opens += 1;
    const origClose = handle.close.bind(handle);
    handle.close = async () => {
      await origClose();
      if (opens === 1) {
        fs.writeFileSync(target, JSON.stringify({ version: 1, skills: {} }));
      }
    };
  }
  return handle;
};
require("node:module").syncBuiltinESMExports();`,
    );
    expect(await cli(["demo"], true, ["--require", swapHook])).toMatchObject({
      code: 0,
      data: {
        managed: {
          lockStatus: "present",
          lockValid: true,
          localStatus: "clean",
          upstreamStatus: "changed",
          applyBlocked: false,
        },
      },
    });
    expect(await cli(["demo"])).toMatchObject({
      code: 0,
      data: {
        managed: {
          lockStatus: "unmanaged",
          lockValid: true,
          source: null,
          localStatus: "unmanaged",
          applyBlocked: true,
        },
      },
    });
  });

  it("checks default catalog before suggesting update even when --catalog is valid", async () => {
    await writeFile(path.join(upstream, "attachment"), "v2");
    const defaultCatalogPath = path.join(home, "catalog.json");
    const altCatalogPath = path.join(root, "alt-catalog.json");
    const validCatalog = await readFile(defaultCatalogPath, "utf8");
    await writeFile(altCatalogPath, validCatalog);

    await writeFile(defaultCatalogPath, "{broken");
    const brokenDefault = await cli(["demo"]);
    expect(brokenDefault).toMatchObject({
      code: 3,
      data: {
        catalog: { status: "unknown", defaultStatus: "invalid" },
        runtime: { readable: false },
        managed: { localStatus: "clean", upstreamStatus: "changed", applyBlocked: false },
        nextSteps: expect.arrayContaining([expect.stringContaining("默认 catalog")]),
      },
    });
    expect(brokenDefault.data.nextSteps.join("\n")).not.toContain("update demo");

    const customCatalog = await cli(["demo", "--catalog", altCatalogPath]);
    expect(customCatalog).toMatchObject({
      code: 3,
      data: {
        catalog: { status: "present", defaultStatus: "invalid" },
        runtime: { readable: true },
        managed: { localStatus: "clean", upstreamStatus: "changed", applyBlocked: false },
        nextSteps: expect.arrayContaining([expect.stringContaining("默认 catalog")]),
      },
    });
    expect(customCatalog.data.nextSteps.join("\n")).not.toContain("update demo");

    await writeFile(defaultCatalogPath, validCatalog);
    expect(await cli(["demo"])).toMatchObject({
      code: 0,
      data: {
        catalog: { status: "present", defaultStatus: "present", defaultIssue: null },
        managed: { localStatus: "clean", upstreamStatus: "changed", applyBlocked: false },
        nextSteps: expect.arrayContaining([expect.stringContaining("update demo")]),
      },
    });
  });

  it("accepts symlinked regular catalog, rejects broken links and FIFOs, and deduplicates alias paths", async () => {
    await writeFile(path.join(upstream, "attachment"), "v2");
    const defaultCatalogPath = path.join(home, "catalog.json");
    const target = path.join(root, "real-catalog.json");
    const validContent = await readFile(defaultCatalogPath, "utf8");
    await writeFile(target, validContent);
    await rm(defaultCatalogPath);
    await symlink(target, defaultCatalogPath);
    expect(await cli(["demo"])).toMatchObject({
      code: 0,
      data: {
        catalog: { status: "present", defaultStatus: "present", defaultIssue: null },
        runtime: { readable: true },
        managed: { localStatus: "clean", upstreamStatus: "changed", applyBlocked: false },
        nextSteps: expect.arrayContaining([expect.stringContaining("update demo")]),
      },
    });

    // Alias parent directory pointing to the same default catalog must only open the file once.
    await rm(defaultCatalogPath);
    await writeFile(defaultCatalogPath, validContent);
    const aliasDir = path.join(root, "hub-alias");
    await symlink(home, aliasDir);
    const aliasHook = path.join(root, "alias-single-open.cjs");
    await writeFile(
      aliasHook,
      `const fs = require("node:fs");
const path = require("node:path");
const defaultTarget = fs.realpathSync(${JSON.stringify(defaultCatalogPath)});
let opens = 0;
const origOpen = fs.promises.open;
fs.promises.open = async function (p, ...args) {
  const handle = await origOpen.call(this, p, ...args);
  if (fs.existsSync(p) && fs.realpathSync(p) === defaultTarget) {
    opens += 1;
    const origClose = handle.close.bind(handle);
    handle.close = async () => {
      await origClose();
      if (opens === 1) fs.writeFileSync(defaultTarget, "{broken");
    };
  }
  return handle;
};
require("node:module").syncBuiltinESMExports();`,
    );
    expect(
      await cli(["demo", "--catalog", path.join(aliasDir, "catalog.json")], true, [
        "--require",
        aliasHook,
      ]),
    ).toMatchObject({
      code: 0,
      data: {
        catalog: { status: "present", defaultStatus: "present", defaultIssue: null },
        runtime: { readable: true },
      },
    });

    // Broken symlinks and FIFOs are rejected without hanging.
    await rm(defaultCatalogPath);
    await symlink(path.join(root, "missing-catalog.json"), defaultCatalogPath);
    expect(await cli(["demo"])).toMatchObject({
      code: 3,
      data: {
        catalog: { status: "unknown", defaultStatus: "invalid" },
        runtime: { readable: false },
      },
    });

    await rm(defaultCatalogPath);
    await exec("mkfifo", [defaultCatalogPath]);
    expect(await cli(["demo"])).toMatchObject({
      code: 3,
      data: {
        catalog: { status: "unknown", defaultStatus: "invalid" },
        runtime: { readable: false },
      },
    });
  });

  it("keeps copy and lock diagnostics when catalog entries are malformed regardless of key order", async () => {
    const defaultCatalogPath = path.join(home, "catalog.json");
    const validCatalog = JSON.parse(await readFile(defaultCatalogPath, "utf8")) as {
      version: number;
      updatedAt: string;
      skills: Record<string, unknown>;
    };
    const demoEntry = validCatalog.skills.demo;

    for (const skills of [
      { unrelated: null, demo: demoEntry },
      { demo: demoEntry, unrelated: null },
      { wrongKey: demoEntry },
      { demo: demoEntry, aliasKey: demoEntry },
      { aliasKey: demoEntry, demo: demoEntry },
      { demo: { ...(demoEntry as object), provenance: { sourceRef: { toString: null } } } },
      { demo: { ...(demoEntry as object), provenance: { scope: "global" } } },
      { demo: null },
    ]) {
      await writeFile(
        defaultCatalogPath,
        JSON.stringify({ version: 1, updatedAt: validCatalog.updatedAt, skills }),
      );
      const report = await cli(["demo"]);
      expect(report).toMatchObject({
        code: 3,
        data: {
          catalog: { status: "unknown", defaultStatus: "invalid" },
          runtime: { readable: false },
          copies: { conflict: false },
          managed: { lockStatus: "present", localStatus: "clean" },
        },
      });
      expect(report.data.nextSteps.join("\n")).not.toContain("update demo");

      const textReport = await cli(["demo"], false);
      expect(textReport.code).toBe(3);
      expect(String(textReport.data)).toContain("来源记录:");
    }

    await writeFile(defaultCatalogPath, JSON.stringify(validCatalog));
    expect(await cli(["demo"])).toMatchObject({
      code: 0,
      data: {
        catalog: { status: "present", defaultStatus: "present" },
        runtime: { readable: true },
      },
    });
  });

  it("checks catalog identity by inode and keeps --catalog hint when runtime is unreadable", async () => {
    const defaultCatalogPath = path.join(home, "catalog.json");
    const validCatalog = JSON.parse(await readFile(defaultCatalogPath, "utf8")) as {
      version: number;
      updatedAt: string;
      skills: Record<string, Record<string, unknown>>;
    };
    const otherHome = path.join(root, "other-home");
    const aliasHome = path.join(root, "alias-home");
    const hardlinkCatalog = path.join(root, "hardlink-catalog.json");
    const unreadableCatalog = path.join(root, "unreadable-catalog.json");

    await mkdir(otherHome, { recursive: true });
    await writeFile(path.join(otherHome, "catalog.json"), JSON.stringify(validCatalog));
    await symlink(otherHome, aliasHome);

    await writeFile(defaultCatalogPath, "{broken");
    const aliasReport = await cli(["demo", "--catalog", path.join(aliasHome, "catalog.json")]);
    expect(aliasReport).toMatchObject({
      code: 3,
      data: {
        catalog: { status: "present", defaultStatus: "invalid" },
        runtime: { readable: true },
      },
    });
    expect(aliasReport.data.nextSteps.join("\n")).not.toContain("update demo");

    await link(defaultCatalogPath, hardlinkCatalog);
    const brokenHardlinkReport = await cli(["demo", "--catalog", hardlinkCatalog]);
    expect(brokenHardlinkReport).toMatchObject({
      code: 3,
      data: {
        catalog: { status: "unknown", defaultStatus: "invalid" },
        runtime: { readable: false },
      },
    });

    await writeFile(defaultCatalogPath, JSON.stringify(validCatalog));
    const fixedHardlinkReport = await cli(["demo", "--catalog", hardlinkCatalog]);
    expect(fixedHardlinkReport).toMatchObject({
      code: 0,
      data: {
        catalog: { status: "present", defaultStatus: "present" },
        runtime: { readable: true },
      },
    });

    await writeFile(
      unreadableCatalog,
      JSON.stringify({
        version: 1,
        updatedAt: validCatalog.updatedAt,
        skills: {
          demo: {
            ...validCatalog.skills.demo,
            path: path.join(root, "missing-runtime-skill"),
          },
        },
      }),
    );
    const unreadableReport = await cli(["demo", "--catalog", unreadableCatalog]);
    expect(unreadableReport.data).toMatchObject({
      catalog: { status: "present", defaultStatus: "present" },
      runtime: { readable: false },
    });
    expect(unreadableReport.data.nextSteps.join("\n")).toContain(
      `read demo --catalog ${unreadableCatalog} --max-chars 1`,
    );
  });

  it("shell-quotes --catalog paths containing spaces or single quotes in nextSteps", async () => {
    const defaultCatalogPath = path.join(home, "catalog.json");
    const validCatalog = JSON.parse(await readFile(defaultCatalogPath, "utf8")) as {
      version: number;
      updatedAt: string;
      skills: Record<string, Record<string, unknown>>;
    };
    const env = {
      ...process.env,
      HOME: root,
      SKILL_HUB_HOME: home,
      SKILL_HUB_CONFIG: "",
      SKILL_HUB_USAGE_LOG: path.join(root, "usage.jsonl"),
      PATH: path.join(root, "bin"),
    };

    for (const [folderName, expectedQuotedSuffix] of [
      ["folder with space", "folder with space/catalog.json'"],
      ["it's a folder", "it'\\''s a folder/catalog.json'"],
    ] as const) {
      const dir = path.join(root, folderName);
      const customCatalog = path.join(dir, "catalog.json");
      await mkdir(dir, { recursive: true });
      await writeFile(
        customCatalog,
        JSON.stringify({
          version: 1,
          updatedAt: validCatalog.updatedAt,
          skills: {
            demo: {
              ...validCatalog.skills.demo,
              path: path.join(dir, "missing-skill"),
            },
          },
        }),
      );

      const report = await cli(["demo", "--catalog", customCatalog]);
      expect(report.data).toMatchObject({
        catalog: { status: "present", defaultStatus: "present" },
        runtime: { readable: false },
      });
      const step = report.data.nextSteps.find((item: string) => item.includes("用 read "));
      expect(step).toBeDefined();
      expect(step).toContain(expectedQuotedSuffix);
      const cmdMatch = step.match(/read .* --max-chars 1/);
      expect(cmdMatch).not.toBeNull();

      let parsed: Record<string, unknown>;
      try {
        const res = await exec(
          "/bin/sh",
          ["-c", `exec "$0" "$1" ${cmdMatch![0]} --json`, process.execPath, cliPath],
          { env, timeout: 10000 },
        );
        parsed = JSON.parse(res.stdout) as Record<string, unknown>;
      } catch (err) {
        const failure = err as { stdout: string };
        parsed = JSON.parse(failure.stdout) as Record<string, unknown>;
      }
      expect(parsed.code).not.toBe("E_CONFIG");
      expect(["E_PATH", "E_NOT_FOUND"]).toContain(parsed.code);
    }
  });

  it("returns the exact file path and hash from the same runtime read even if symlink swaps or disappears after close", async () => {
    const runtimeHolder = path.join(root, "runtime-holder");
    const targetA = path.join(root, "target-a");
    const targetB = path.join(root, "target-b");
    await mkdir(runtimeHolder, { recursive: true });
    await cp(canonical, targetA, { recursive: true });
    await cp(canonical, targetB, { recursive: true });
    const bodyA = await readFile(path.join(targetA, "SKILL.md"), "utf8");
    const bodyB = "---\nname: demo\ndescription: fixture B\n---\nBODY B\n";
    await writeFile(path.join(targetB, "SKILL.md"), bodyB);
    const hashA = sha256Content(bodyA);
    const hashB = sha256Content(bodyB);

    const linkRoot = path.join(runtimeHolder, "demo");
    await symlink(targetA, linkRoot);
    await writeCatalog(
      path.join(home, "catalog.json"),
      buildCatalog([await parseSkillMd(path.join(linkRoot, "SKILL.md"))]),
    );

    const swapHook = path.join(root, "swap-runtime-link.cjs");
    await writeFile(
      swapHook,
      `const fs = require("node:fs");
const path = require("node:path");
const targetAFile = path.join(fs.realpathSync(${JSON.stringify(targetA)}), "SKILL.md");
const linkRoot = ${JSON.stringify(linkRoot)};
const targetB = ${JSON.stringify(targetB)};
const origOpen = fs.promises.open;
fs.promises.open = async function (p, ...args) {
  const handle = await origOpen.call(this, p, ...args);
  if (fs.existsSync(p) && fs.realpathSync(p) === targetAFile) {
    const origClose = handle.close.bind(handle);
    handle.close = async () => {
      await origClose();
      fs.unlinkSync(linkRoot);
      fs.symlinkSync(targetB, linkRoot);
    };
  }
  return handle;
};
require("node:module").syncBuiltinESMExports();`,
    );

    const swapped = await cli(["demo"], true, ["--require", swapHook]);
    expect(swapped).toMatchObject({
      code: 0,
      data: {
        runtime: {
          readable: true,
          actual: path.join(targetA, "SKILL.md"),
          hash: hashA,
        },
      },
    });
    expect(swapped.data.runtime.hash).not.toBe(hashB);

    const unlinkHook = path.join(root, "unlink-runtime-link.cjs");
    await writeFile(
      unlinkHook,
      `const fs = require("node:fs");
const path = require("node:path");
const targetBFile = path.join(fs.realpathSync(${JSON.stringify(targetB)}), "SKILL.md");
const linkRoot = ${JSON.stringify(linkRoot)};
const origOpen = fs.promises.open;
fs.promises.open = async function (p, ...args) {
  const handle = await origOpen.call(this, p, ...args);
  if (fs.existsSync(p) && fs.realpathSync(p) === targetBFile) {
    const origClose = handle.close.bind(handle);
    handle.close = async () => {
      await origClose();
      if (fs.existsSync(linkRoot)) fs.unlinkSync(linkRoot);
    };
  }
  return handle;
};
require("node:module").syncBuiltinESMExports();`,
    );

    expect(await cli(["demo"], true, ["--require", unlinkHook])).toMatchObject({
      code: 0,
      data: {
        runtime: {
          readable: true,
          actual: path.join(targetB, "SKILL.md"),
          hash: hashB,
        },
      },
    });
  });

  it("reuses the inspected catalog snapshot without scanning canonical when catalog disappears", async () => {
    const defaultCatalogPath = path.join(home, "catalog.json");
    const canonicalRoot = path.join(home, "skills");
    await mkdir(path.join(canonicalRoot, "unrelated"), { recursive: true });
    const hook = path.join(root, "catalog-disappears.cjs");
    await writeFile(
      hook,
      `const fs = require("node:fs");
const path = require("node:path");
const catalogTarget = ${JSON.stringify(defaultCatalogPath)};
const canonicalRoot = fs.realpathSync(${JSON.stringify(canonicalRoot)});
const origOpen = fs.promises.open;
fs.promises.open = async function (p, ...args) {
  const handle = await origOpen.call(this, p, ...args);
  if (path.resolve(String(p)) === catalogTarget) {
    const origClose = handle.close.bind(handle);
    handle.close = async () => {
      await origClose();
      if (fs.existsSync(catalogTarget)) fs.unlinkSync(catalogTarget);
    };
  }
  return handle;
};
const origReaddir = fs.promises.readdir;
fs.promises.readdir = async function (dir, ...args) {
  if (fs.existsSync(dir) && fs.realpathSync(dir) === canonicalRoot) {
    fs.writeFileSync(${JSON.stringify(path.join(root, "unexpected-canonical-scan"))}, dir);
    throw new Error("unexpected canonical scan");
  }
  return origReaddir.call(this, dir, ...args);
};
require("node:module").syncBuiltinESMExports();`,
    );
    expect(await cli(["demo"], true, ["--require", hook])).toMatchObject({
      code: 0,
      data: {
        catalog: { status: "present" },
        runtime: { readable: true },
      },
    });
    await expect(lstat(path.join(root, "unexpected-canonical-scan"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("blocks nested canonical .git metadata while permitting a safe root .git directory", async () => {
    await mkdir(path.join(canonical, "sub"), { recursive: true });
    await writeFile(path.join(canonical, "sub", "note"), "sub-v1");
    const subHash = await hashSkillTree(canonical);
    const validLock = JSON.parse(await readFile(lockPath, "utf8"));
    validLock.skills.demo.treeHash = subHash;
    await writeFile(lockPath, JSON.stringify(validLock));

    await writeFile(path.join(upstream, "attachment"), "v2");
    await mkdir(path.join(canonical, "sub", ".git"), { recursive: true });
    const nestedGit = await cli(["demo"]);
    expect(nestedGit).toMatchObject({
      code: 3,
      data: {
        managed: {
          localStatus: "clean",
          upstreamStatus: "changed",
          canonicalGitSafe: false,
          applyBlocked: true,
        },
      },
    });
    expect(nestedGit.data.nextSteps.join("\n")).not.toContain("update demo");

    await rm(path.join(canonical, "sub", ".git"), { recursive: true, force: true });
    await mkdir(path.join(canonical, ".git"), { recursive: true });
    expect(await cli(["demo"])).toMatchObject({
      code: 0,
      data: {
        managed: {
          localStatus: "clean",
          upstreamStatus: "changed",
          canonicalGitSafe: true,
          applyBlocked: false,
          issues: [],
        },
        nextSteps: expect.arrayContaining([expect.stringContaining("update demo")]),
      },
    });
  });

  it("does not scan siblings when runtime fallback would need the entire store", async () => {
    await rm(path.join(home, "catalog.json"));
    await symlink(upstream, path.join(home, "skills", "unrelated"));
    const before = await snapshot(root);
    expect(await cli(["demo"])).toMatchObject({
      code: 3,
      data: {
        catalog: { status: "missing" },
        runtime: { readable: null, path: null },
        managed: { localStatus: "clean", upstreamStatus: "unchanged" },
      },
    });
    expect(await snapshot(root)).toEqual(before);
  });

  it("does not confuse an invalid descriptor with an unreadable body or an unknown tree hash", async () => {
    await writeFile(path.join(canonical, "SKILL.md"), "local note without frontmatter");
    const lock = JSON.parse(await readFile(lockPath, "utf8"));
    lock.skills.other = { type: "malformed sibling" };
    await writeFile(lockPath, JSON.stringify(lock));
    expect(await cli(["demo"])).toMatchObject({
      code: 3,
      data: {
        runtime: { readable: true },
        copies: { conflict: null },
        managed: {
          lockStatus: "present",
          localStatus: "modified",
          upstreamStatus: "unchanged",
          applyBlocked: true,
        },
      },
    });
  });

  it("distinguishes broken links, wrong Hub targets and a proven difference amid an unknown copy", async () => {
    const peer = path.join(home, "skills", "peer");
    await mkdir(peer);
    const projection = path.join(agent, "demo");
    await symlink(peer, projection);
    await cp(canonical, path.join(root, "copies", "demo"), { recursive: true });
    await writeFile(path.join(root, "copies", "demo", "attachment"), "different");
    expect(await cli(["demo"])).toMatchObject({
      data: {
        copies: {
          conflict: true,
          items: expect.arrayContaining([
            expect.objectContaining({ role: "agent", status: "wrong_target", actual: peer }),
          ]),
        },
        managed: { localStatus: "clean", applyBlocked: false },
      },
    });
    await rm(peer, { recursive: true });
    expect(await cli(["demo"])).toMatchObject({
      code: 3,
      data: {
        copies: {
          conflict: true,
          items: expect.arrayContaining([
            expect.objectContaining({ role: "agent", status: "broken_link" }),
          ]),
        },
      },
    });
  });

  it("rejects pre-open parent directory swap instead of pairing path A with hash B", async () => {
    const targetA = path.join(root, "pre-open-target-a");
    const targetB = path.join(root, "pre-open-target-b");
    await cp(canonical, targetA, { recursive: true });
    await cp(canonical, targetB, { recursive: true });
    const bodyB = "---\nname: demo\ndescription: fixture B\n---\nBODY B\n";
    await writeFile(path.join(targetB, "SKILL.md"), bodyB);

    await writeCatalog(
      path.join(home, "catalog.json"),
      buildCatalog([await parseSkillMd(path.join(targetA, "SKILL.md"))]),
    );

    const preSwapHook = path.join(root, "pre-open-swap-runtime.cjs");
    await writeFile(
      preSwapHook,
      `const fs = require("node:fs");
const path = require("node:path");
const targetA = fs.realpathSync(${JSON.stringify(targetA)});
const targetB = fs.realpathSync(${JSON.stringify(targetB)});
const targetAFile = path.join(targetA, "SKILL.md");
const origOpen = fs.promises.open;
let swapped = false;
fs.promises.open = async function (p, ...args) {
  if (!swapped && p === targetAFile) {
    swapped = true;
    fs.rmSync(targetA, { recursive: true, force: true });
    fs.symlinkSync(targetB, targetA);
  }
  return origOpen.call(this, p, ...args);
};
require("node:module").syncBuiltinESMExports();`,
    );

    const swapped = await cli(["demo"], true, ["--require", preSwapHook]);
    expect(swapped).toMatchObject({
      code: 3,
      data: {
        runtime: {
          readable: false,
          actual: null,
          hash: null,
        },
      },
    });
  });

  it("preserves shell-quoted --config in update and read hints", async () => {
    const env = {
      ...process.env,
      HOME: root,
      SKILL_HUB_HOME: home,
      SKILL_HUB_CONFIG: "",
      SKILL_HUB_USAGE_LOG: path.join(root, "usage.jsonl"),
      PATH: path.join(root, "bin"),
    };

    const configDir = path.join(root, "my's config");
    const customHub = path.join(root, "custom-hub");
    const customCanonical = path.join(customHub, "skills", "demo");
    await mkdir(configDir, { recursive: true });
    await mkdir(path.dirname(customCanonical), { recursive: true });
    await cp(canonical, customCanonical, { recursive: true });
    // Remove default canonical so running update without --config would fail with E_NOT_FOUND.
    await rm(canonical, { recursive: true, force: true });
    await writeCatalog(
      path.join(home, "catalog.json"),
      buildCatalog([await parseSkillMd(path.join(customCanonical, "SKILL.md"))]),
    );
    await writeFile(path.join(upstream, "attachment"), "v2 upstream change");

    const customConfig = path.join(configDir, "config.yaml");
    await writeFile(
      customConfig,
      `version: 1\ncanonical_dir: ${customHub}/skills\nindex_dir: ${home}/index\nbackup_dir: ${home}/backups\nagents: []\nsources: []\n`,
    );

    const updateReport = await cli(["demo", "--config", customConfig]);
    expect(updateReport).toMatchObject({
      code: 0,
      data: {
        managed: {
          updateAvailable: true,
          applyBlocked: false,
        },
      },
    });
    const updateStep = updateReport.data.nextSteps.find((s: string) => s.includes("update demo"));
    expect(updateStep).toBeDefined();
    expect(updateStep).toContain("my'\\''s config/config.yaml'");
    const updateCmdMatch = updateStep.match(/update demo --config .*?(?= 预览)/);
    expect(updateCmdMatch).not.toBeNull();

    const runUpdate = await exec(
      "/bin/sh",
      ["-c", `exec "$0" "$1" ${updateCmdMatch![0]} --json`, process.execPath, cliPath],
      { env, timeout: 10000 },
    );
    expect(JSON.parse(runUpdate.stdout)).toMatchObject({ action: "update", dryRun: true });

    const brokenCatalog = path.join(root, "broken-runtime-catalog.json");
    const currentCatalog = JSON.parse(await readFile(path.join(home, "catalog.json"), "utf8")) as {
      version: number;
      updatedAt: string;
      skills: Record<string, Record<string, unknown>>;
    };
    await writeFile(
      brokenCatalog,
      JSON.stringify({
        version: 1,
        updatedAt: currentCatalog.updatedAt,
        skills: {
          demo: {
            ...currentCatalog.skills.demo,
            path: path.join(root, "missing-custom-runtime"),
          },
        },
      }),
    );

    const readReport = await cli(["demo", "--config", customConfig, "--catalog", brokenCatalog]);
    expect(readReport.data.runtime.readable).toBe(false);
    const readStep = readReport.data.nextSteps.find((s: string) => s.includes("用 read "));
    expect(readStep).toBeDefined();
    expect(readStep).toContain(`--config '${configDir.replaceAll("'", "'\\''")}/config.yaml'`);
    expect(readStep).toContain(`--catalog ${brokenCatalog}`);
  });

  it("separates check-updates hints from trailing punctuation for default and --config paths offline", async () => {
    const configDir = path.join(root, "my's config");
    const customConfig = path.join(configDir, "config.yaml");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      customConfig,
      `version: 1\ncanonical_dir: ${home}/skills\nindex_dir: ${home}/index\nbackup_dir: ${home}/backups\nagents: []\nsources: []\n`,
    );

    await writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          demo: {
            type: "github",
            url: "https://github.com/synthetic/fixture.git",
            ref: "main",
            commit: "a".repeat(40),
            subpath: ".",
            treeHash: lockedHash,
          },
        },
      }),
    );

    const defaultReport = await cli(["demo"]);
    const defaultStep = defaultReport.data.nextSteps.find((s: string) =>
      s.includes("check-updates "),
    );
    expect(defaultStep).toContain("check-updates demo 检查上游。");
    const defaultCmd = defaultStep.match(/check-updates .*?(?= 检查上游。)/);
    expect(defaultCmd).not.toBeNull();
    const defaultParsed = await exec(
      "/bin/sh",
      [
        "-c",
        `exec "$0" -e 'console.log(JSON.stringify(process.argv.slice(2)))' _ ${defaultCmd![0]}`,
        process.execPath,
      ],
      { timeout: 10000 },
    );
    expect(JSON.parse(defaultParsed.stdout)).toEqual(["check-updates", "demo"]);

    const configReport = await cli(["demo", "--config", customConfig]);
    const configStep = configReport.data.nextSteps.find((s: string) =>
      s.includes("check-updates "),
    );
    expect(configStep).toContain(
      `check-updates demo --config '${configDir.replaceAll("'", "'\\''")}/config.yaml' 检查上游。`,
    );
    const configCmd = configStep.match(/check-updates .*?(?= 检查上游。)/);
    expect(configCmd).not.toBeNull();
    const configParsed = await exec(
      "/bin/sh",
      [
        "-c",
        `exec "$0" -e 'console.log(JSON.stringify(process.argv.slice(2)))' _ ${configCmd![0]}`,
        process.execPath,
      ],
      { timeout: 10000 },
    );
    expect(JSON.parse(configParsed.stdout)).toEqual([
      "check-updates",
      "demo",
      "--config",
      customConfig,
    ]);
  });
});
