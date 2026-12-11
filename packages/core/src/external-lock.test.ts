import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewExternalLock } from "./external-lock.js";

const { transportCalled } = vi.hoisted(() => ({
  transportCalled: vi.fn(() => {
    throw new Error("external lock preview used a network or subprocess");
  }),
}));
vi.mock("node:child_process", () => ({
  exec: transportCalled,
  execFile: transportCalled,
  spawn: transportCalled,
}));
vi.mock("node:http", () => ({ get: transportCalled, request: transportCalled }));
vi.mock("node:https", () => ({ get: transportCalled, request: transportCalled }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: vi.fn(),
}));

const commit = "a".repeat(40);
let workspace: string;
let options: { cwd: string; canonicalDir: string; stateDir: string };

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "skill-hub-external-lock-"));
  options = {
    cwd: workspace,
    canonicalDir: path.join(workspace, "canonical"),
    stateDir: path.join(workspace, "state"),
  };
  transportCalled.mockClear();
  vi.mocked(homedir).mockReturnValue(workspace);
  vi.stubGlobal("fetch", transportCalled);
});

afterEach(async () => {
  try {
    expect(transportCalled).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true });
  }
});

async function jsonFile(relative: string, body: unknown) {
  const file = path.join(workspace, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(body, null, 2));
  return file;
}

async function snapshot(dir: string): Promise<unknown> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  return Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      const info = await lstat(full);
      return [
        entry.name,
        info.mode,
        info.mtimeMs,
        info.ctimeMs,
        entry.isDirectory() ? await snapshot(full) : await readFile(full, "utf8"),
      ];
    }),
  );
}

const skill = {
  source: "example/skills",
  sourceType: "github",
  sourceUrl: "https://github.com/example/skills",
};

describe("previewExternalLock", () => {
  it("reads the global v2 lock under XDG and keeps the legacy hash distinct", async () => {
    vi.stubEnv("XDG_STATE_HOME", path.join(workspace, "xdg"));
    const lockPath = await jsonFile("xdg/skills/.skill-lock.json", {
      version: 2,
      skills: { alpha: { ...skill, contentHash: "legacy digest" } },
    });
    const before = await snapshot(workspace);

    const result = await previewExternalLock({ ...options, format: "vercel-global" });
    expect(result).toMatchObject({
      format: "vercel-global",
      lockPath,
      version: 2,
      issues: [],
      summary: { total: 1, supported: 1, unsupported: 0, canonicalPresent: 0, managedLocked: 0 },
      entries: [
        {
          key: "alpha",
          name: "alpha",
          externalHash: { kind: "contentHash", value: "legacy digest" },
          canonicalPresent: false,
          managedLocked: false,
          suggestedCommand:
            "skill-hub install https://github.com/example/skills.git --skill alpha --dry-run",
        },
      ],
    });
    expect(await snapshot(workspace)).toEqual(before);
    await expect(lstat(options.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(options.canonicalDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reads global v3 and reports the Hub canonical and managed state separately", async () => {
    vi.stubEnv("XDG_STATE_HOME", undefined);
    const lockPath = await jsonFile(".agents/.skill-lock.json", {
      version: 3,
      skills: {
        alpha: {
          ...skill,
          sourceUrl: "https://github.com/example/skills/tree/feature/topic/groups/alpha",
          ref: "feature/topic",
          commit,
          skillPath: "groups/alpha/SKILL.md",
          skillFolderHash: "external-folder-sha",
        },
        beta: skill,
      },
    });
    await mkdir(path.join(options.canonicalDir, "alpha"), { recursive: true });
    await writeFile(path.join(options.canonicalDir, "alpha", "skill.md"), "# alpha");
    await jsonFile("state/managed-lock.json", {
      version: 1,
      skills: {
        beta: {
          type: "local",
          path: path.join(workspace, "other-source"),
          subpath: ".",
          treeHash: `sha256:${"b".repeat(64)}`,
        },
      },
    });
    const before = await snapshot(workspace);

    const result = await previewExternalLock({ ...options, format: "vercel-global" });
    expect(result.lockPath).toBe(lockPath);
    expect(result.issues).toEqual([]);
    expect(result.entries).toMatchObject([
      {
        name: "alpha",
        sourceType: "github",
        source: "example/skills",
        ref: "feature/topic",
        commit,
        subpath: "groups/alpha",
        externalHash: { kind: "skillFolderHash", value: "external-folder-sha" },
        canonicalPresent: true,
        managedLocked: false,
        suggestedCommand: `skill-hub adopt github:example/skills/groups/alpha --skill alpha --ref ${commit} --dry-run`,
      },
      { name: "beta", canonicalPresent: false, managedLocked: true, suggestedCommand: null },
    ]);
    expect(result.entries[0]).not.toHaveProperty("treeHash");
    expect(await snapshot(workspace)).toEqual(before);
  });

  it("reads project v2 with skill-file scope, safely quoted paths and unsupported sources", async () => {
    await jsonFile("skills-lock.json", {
      version: 2,
      skills: {
        alpha: {
          sourceType: "github",
          source: "example/skills",
          skillPath: "skills/alpha's docs/SKILL.md",
          computedHash: "project-hash",
          computedHashScope: "skill-file",
        },
        package: { sourceType: "node_modules", source: "some-package", computedHash: "other-hash" },
        local: { sourceType: "local", source: "../no-such-source", computedHash: "" },
        renamed: { ...skill, skillName: "original", computedHash: "hash" },
      },
    });
    const before = await snapshot(workspace);
    const report = await previewExternalLock({ ...options, format: "vercel-local" });
    expect(report.issues).toEqual([]);
    expect(report.entries).toMatchObject([
      {
        key: "alpha",
        subpath: "skills/alpha's docs",
        externalHash: { kind: "computedHash", value: "project-hash", scope: "skill-file" },
        suggestedCommand:
          "skill-hub install 'github:example/skills/skills/alpha'\\''s docs' --skill alpha --dry-run",
      },
      {
        key: "package",
        supported: false,
        unsupportedReason: expect.any(String),
        suggestedCommand: null,
      },
      { key: "local", supported: false, externalHash: null, suggestedCommand: null },
      {
        key: "renamed",
        supported: false,
        provenance: { sourceName: "original" },
        suggestedCommand: null,
      },
    ]);
    expect(await snapshot(workspace)).toEqual(before);
  });

  it("retains Skillshare nested identities and provenance without trusting audit acceptance", async () => {
    await jsonFile(".metadata.json", {
      version: 1,
      audit_accepted: { "one/demo": ["audit-waiver"] },
      entries: {
        "one/demo": {
          source: "example/first",
          type: "github-subdir",
          repo_url: "https://github.com/example/first.git",
          subdir: "skills/demo",
          branch: "stable",
          commit,
          tree_hash: "first-external",
          audit_accepted: ["entry-waiver"],
        },
        "two/demo": {
          source: "example/second",
          type: "github",
          file_hashes: { "SKILL.md": "sha256:sample" },
        },
        another: { source: "example/third", type: "github", group: "three" },
        tracked: { source: "example/pack", tracked: true },
      },
    });
    const before = await snapshot(workspace);
    const report = await previewExternalLock({ ...options, format: "skillshare" });
    expect(report.entries).toMatchObject([
      {
        key: "one/demo",
        name: "demo",
        source: "example/first",
        ref: "stable",
        commit,
        subpath: "skills/demo",
        externalHash: { kind: "tree_hash", value: "first-external" },
        provenance: { sourceUrl: "https://github.com/example/first.git", relativePath: "one/demo" },
        supported: true,
        suggestedCommand: null,
      },
      {
        key: "two/demo",
        name: "demo",
        source: "example/second",
        provenance: { relativePath: "two/demo" },
        externalHash: { kind: "file_hashes", value: { "SKILL.md": "sha256:sample" } },
        supported: true,
        suggestedCommand: null,
      },
      {
        key: "another",
        provenance: { relativePath: "three/another", group: "three" },
        suggestedCommand:
          "skill-hub install https://github.com/example/third.git --skill another --dry-run",
      },
      { key: "tracked", provenance: { tracked: true }, supported: false, suggestedCommand: null },
    ]);
    expect(report.summary).toMatchObject({ total: 4, supported: 3, unsupported: 1 });
    expect(report.issues).toMatchObject([{ code: "ambiguous_name", key: "one/demo" }]);
    expect(JSON.stringify(report)).not.toMatch(/audit_accepted|audit-waiver|entry-waiver/);
    expect(await snapshot(workspace)).toEqual(before);
  });

  it("diagnoses missing, invalid JSON, unknown version and invalid map independently", async () => {
    const input = { ...options, format: "vercel-local" } as const;
    expect((await previewExternalLock(input)).issues[0]?.code).toBe("missing_file");
    await writeFile(path.join(workspace, "skills-lock.json"), "{oops");
    expect((await previewExternalLock(input)).issues[0]?.code).toBe("invalid_json");
    await jsonFile("skills-lock.json", { version: 3, skills: {} });
    const unsupported = await previewExternalLock(input);
    expect(unsupported.version).toBe(3);
    expect(unsupported.issues[0]?.code).toBe("unsupported_version");
    await jsonFile("skills-lock.json", { version: 2, skills: [] });
    expect((await previewExternalLock(input)).issues[0]?.code).toBe("invalid_schema");
  });

  it("retains malformed entries, rejects unsafe origins, and leaves broken Hub state untouched", async () => {
    await jsonFile("skills-lock.json", {
      version: 2,
      skills: {
        broken: null,
        "bad/path": skill,
        outside: { ...skill, skillPath: "skills/../SKILL.md" },
        credentials: { ...skill, sourceUrl: "https://fixture-secret@github.com/example/skills" },
        mismatch: { ...skill, sourceUrl: "https://github.com/other/repo" },
        valid: skill,
      },
    });
    await mkdir(options.stateDir);
    await writeFile(path.join(options.stateDir, "managed-lock.json"), "{corrupt");
    const before = await snapshot(workspace);

    const report = await previewExternalLock({ ...options, format: "vercel-local" });
    expect(report.entries).toHaveLength(6);
    expect(report.issues.map((issue) => [issue.code, issue.key])).toEqual([
      ["invalid_managed_lock", undefined],
      ["invalid_entry", "broken"],
      ["invalid_entry", "bad/path"],
      ["invalid_entry", "outside"],
    ]);
    expect(report.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "credentials", supported: false, suggestedCommand: null }),
        expect.objectContaining({ key: "mismatch", supported: false, suggestedCommand: null }),
        expect.objectContaining({
          key: "valid",
          supported: true,
          managedLocked: null,
          suggestedCommand: null,
        }),
      ]),
    );
    expect(JSON.stringify(report)).not.toContain("fixture-secret");
    expect(await snapshot(workspace)).toEqual(before);
  });

  it("does not follow an external lock symlink or suggest adopting a linked canonical entry", async () => {
    const lockPath = await jsonFile("real.json", { version: 2, skills: { alpha: skill } });
    await symlink(lockPath, path.join(workspace, "skills-lock.json"));
    const linked = await previewExternalLock({ ...options, format: "vercel-local" });
    expect(linked.issues[0]?.code).toBe("unreadable_file");
    expect(linked.entries).toEqual([]);

    await mkdir(options.canonicalDir);
    await symlink(workspace, path.join(options.canonicalDir, "alpha"));
    const report = await previewExternalLock({ ...options, format: "vercel-local", lockPath });
    expect(report.issues).toMatchObject([{ code: "invalid_canonical", key: "alpha" }]);
    expect(report.entries).toMatchObject([{ canonicalPresent: null, suggestedCommand: null }]);
  });
});
