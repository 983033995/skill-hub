import { cp, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSourceInput } from "./managed/source-input.js";
import { sourcesForInstall } from "./managed/source.js";

const { git } = vi.hoisted(() => ({ git: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: git }));

const commit = "a".repeat(40);
let workspace: string;
let checkouts: string[];
type GitCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "skill-hub-source-compat-"));
  checkouts = [];
  git.mockReset();
  git.mockImplementation((file: string, args: string[], _options: unknown, done: GitCallback) => {
    expect(file).toBe("git");
    const result = (stdout = "") => done(null, { stdout, stderr: "" });
    if (args[4] === "clone") {
      expect(args.at(-2)).toBe("https://github.com/example/skills.git");
      const target = args.at(-1)!;
      checkouts.push(target);
      void cp(path.join(workspace, "repository"), target, {
        recursive: true,
        verbatimSymlinks: true,
      }).then(() => result(), done);
    } else if (args[6] === "rev-parse") {
      result(`${commit}\n`);
    } else if (args[6] === "fetch" || args[6] === "checkout") {
      result();
    } else {
      done(new Error(`unexpected offline Git command: ${args.join(" ")}`));
    }
  });
});

afterEach(async () => {
  await Promise.all(
    [workspace, ...checkouts].map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function skill(directory: string, name: string) {
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: Test ${name}\n---\n# Fixture\n`,
  );
}

describe("managed GitHub source compatibility", () => {
  it("keeps explicit repository-only shorthand and legacy syntax equivalent", () => {
    const expected = { type: "github", url: "https://github.com/example/skills.git" };
    for (const input of [
      "github:example/skills",
      "example/skills",
      "https://github.com/example/skills.git",
    ]) {
      expect(parseSourceInput(input)).toEqual(expected);
    }
    expect(parseSourceInput("./example/skills")).toMatchObject({ type: "local" });
  });

  it("installs existing multi-level local paths and rejects missing ones without starting Git", async () => {
    const absolute = path.join(workspace, "fixtures/a/demo");
    await skill(absolute, "demo");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(workspace);
    try {
      const result = await sourcesForInstall("fixtures/a/demo", undefined, ["demo"]);
      expect(result.skills[0]!.lock).toMatchObject({
        type: "local",
        path: await realpath(absolute),
        subpath: ".",
      });
      await expect(
        sourcesForInstall("fixtures/a/missing", undefined, undefined),
      ).rejects.toMatchObject({
        code: "E_PATH",
        message: "本地来源不存在",
      });
      await expect(
        sourcesForInstall("fixtures/a/missing", "topic", undefined),
      ).rejects.toMatchObject({ code: "E_CONFIG" });
    } finally {
      cwd.mockRestore();
    }
    expect(git).not.toHaveBeenCalled();
  });

  it("records identical checkout-relative locks for narrowed scans and root --skill", async () => {
    const repository = path.join(workspace, "repository");
    await skill(path.join(repository, "groups/team/alpha"), "alpha");
    await skill(path.join(repository, "groups/team/beta"), "beta");
    await skill(path.join(repository, "elsewhere/gamma"), "gamma");

    const root = await sourcesForInstall("example/skills", "feature/topic", ["alpha"], "base");
    const group = await sourcesForInstall(
      "github:example/skills/groups/team",
      "feature/topic",
      ["alpha"],
      "base",
    );
    const leaf = await sourcesForInstall(
      "github:example/skills/groups/team/alpha",
      "feature/topic",
      undefined,
      "base",
    );
    expect(root.skills[0]!.lock).toEqual(group.skills[0]!.lock);
    expect(root.skills[0]!.lock).toEqual(leaf.skills[0]!.lock);
    expect(leaf.skills[0]!.lock).toMatchObject({
      url: "https://github.com/example/skills.git",
      ref: "feature/topic",
      commit,
      subpath: "groups/team/alpha",
      overlayOf: "base",
    });
    expect(git.mock.calls.filter(([, args]) => args.includes("fetch"))).toHaveLength(3);
    await expect(
      sourcesForInstall("github:example/skills/groups/team", undefined, ["gamma"]),
    ).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    for (const result of [root, group, leaf]) await result.cleanup();
    for (const dir of checkouts) await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    "",
    "/skills",
    "skills/",
    "skills//demo",
    ".",
    "skills/../demo",
    "skills/.git",
    ".GIT/objects",
    "skills\\demo",
    "skills/\u0085demo",
    "skills/demo\t",
  ])("rejects unsafe explicit subpath %j before starting Git", async (subpath) => {
    await expect(
      sourcesForInstall(`github:example/skills/${subpath}`, undefined, undefined),
    ).rejects.toMatchObject({ code: "E_PATH" });
    expect(git).not.toHaveBeenCalled();
  });

  it("rejects a checkout subpath that escapes via a symlink, and cleans up on failure", async () => {
    const repository = path.join(workspace, "repository");
    const outside = path.join(workspace, "outside");
    await skill(outside, "outside");
    await mkdir(repository);
    await symlink(outside, path.join(repository, "escape"));
    await mkdir(path.join(repository, ".git"));
    await symlink(".git", path.join(repository, "metadata"));
    await expect(
      sourcesForInstall("github:example/skills/escape", undefined, undefined),
    ).rejects.toMatchObject({ code: "E_PATH", message: expect.stringContaining("越出") });
    await expect(
      sourcesForInstall("github:example/skills/missing", undefined, undefined),
    ).rejects.toMatchObject({ code: "E_PATH", message: "GitHub 子路径不存在" });
    await expect(
      sourcesForInstall("github:example/skills/metadata", undefined, undefined),
    ).rejects.toMatchObject({ code: "E_PATH", message: "GitHub 子路径不能经过 symlink" });
    for (const dir of checkouts) await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
