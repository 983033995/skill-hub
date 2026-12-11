import { spawnSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const riskyNote = "Synthetic audit fixture: ~/.ssh/id_example\n";
let root: string;
let hub: string;
let source: string;
let bin: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  root = await mkdtemp(path.join(await realpath(tmpdir()), "skill-hub-m3-cli-"));
  hub = path.join(root, "hub");
  source = path.join(root, "alpha");
  bin = path.join(root, "bin");
  for (const dir of [hub, source, bin]) await mkdir(dir);
  await writeFile(
    path.join(source, "SKILL.md"),
    "---\nname: alpha\ndescription: Synthetic fixture\n---\nFixture body.\n",
  );
  // No test can start a real Git transport.
  await writeFile(
    path.join(bin, "git"),
    '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$M3_GIT_LOG"\nexit 99\n',
    { mode: 0o700 },
  );
  env = {
    ...process.env,
    HOME: root,
    XDG_STATE_HOME: path.join(root, "xdg"),
    TMPDIR: root,
    PATH: [bin, process.env.PATH].filter(Boolean).join(path.delimiter),
    SKILL_HUB_HOME: hub,
    SKILL_HUB_CONFIG: "",
    SKILL_HUB_EXTERNAL_SCANNER: "off",
    SKILL_HUB_USAGE_LOG: path.join(root, "usage.jsonl"),
    SKILL_HUB_EVAL_CAPTURE: "",
    TYPESAFE_API_KEY: "",
    M3_GIT_LOG: path.join(root, "git.log"),
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function run(args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  expect(result.signal).toBeNull();
  return result;
}

function cli(...args: string[]) {
  const result = run([...args, "--json"]);
  expect(result.stdout, result.stderr).not.toBe("");
  return { code: result.status, data: JSON.parse(result.stdout) };
}

async function snapshot(dir: string): Promise<unknown> {
  const entries = (await readdir(dir)).sort();
  return Promise.all(
    entries.map(async (name) => {
      const file = path.join(dir, name);
      const info = await lstat(file);
      return [
        name,
        info.mode,
        info.mtimeMs,
        info.ctimeMs,
        info.isDirectory() ? await snapshot(file) : (await readFile(file)).toString("base64"),
      ];
    }),
  );
}

function expectBlocked(result: ReturnType<typeof cli>, complete: boolean) {
  expect(result).toMatchObject({
    code: 2,
    data: {
      code: "E_CONFLICT",
      details: { reason: "audit_blocked", complete, canOverride: complete },
    },
  });
}

async function expectOverride(action: string) {
  const raw = await readFile(path.join(hub, "history.jsonl"), "utf8");
  expect(raw).not.toContain(riskyNote.trim());
  expect(
    raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toContainEqual(
    expect.objectContaining({
      name: "alpha",
      action,
      detail: expect.objectContaining({
        auditOverride: {
          treeHash: expect.stringMatching(/^sha256:[\da-f]{64}$/),
          auditDigest: expect.stringMatching(/^sha256:[\da-f]{64}$/),
          counts: { critical: 0, high: 1, warning: 0, info: 0 },
          rules: ["sensitive-credential-path"],
        },
      }),
    }),
  );
}

it.each(["install", "adopt", "ingest", "ingest metadata"] as const)(
  "%s blocks high risk by default and records explicit acceptance",
  async (action) => {
    await writeFile(path.join(source, "note.txt"), riskyNote);
    if (action === "adopt") {
      const canonical = path.join(hub, "skills", "alpha");
      await mkdir(canonical, { recursive: true });
      for (const file of ["SKILL.md", "note.txt"])
        await writeFile(path.join(canonical, file), await readFile(path.join(source, file)));
    }
    const [command, ...args] =
      action === "ingest metadata"
        ? ["ingest", source, "--no-materialize"]
        : action === "ingest"
          ? [action, source]
          : [action, source, "--apply", "--yes"];
    const before = await snapshot(hub);
    expectBlocked(cli(command!, ...args), true);
    expect(await snapshot(hub)).toEqual(before);
    // A bare boolean flag must not consume the following positional source.
    expect(cli(command!, "--allow-audit-risk", ...args).code).toBe(0);
    await expectOverride(command === "ingest" ? "create" : command!);
  },
);

it("binds update's risk acceptance to the v2 plan and records only the applied override", async () => {
  expect(cli("install", source, "--apply", "--yes").code).toBe(0);
  await writeFile(path.join(source, "note.txt"), riskyNote);
  const ordinary = cli("update", "alpha");
  expect(ordinary).toMatchObject({
    code: 2,
    data: { items: [{ audit: { complete: true, blocked: true } }] },
  });
  const accepted = cli("update", "--allow-audit-risk", "alpha");
  expect(accepted).toMatchObject({
    code: 0,
    data: { items: [{ audit: { complete: true, blocked: false } }] },
  });
  expect(accepted.data.planToken).not.toBe(ordinary.data.planToken);
  const before = await readFile(path.join(hub, "history.jsonl"), "utf8");
  const apply = ["--plan-token", accepted.data.planToken, "--apply", "--yes"];
  expectBlocked(cli("update", "alpha", ...apply), true);
  expect(
    cli(
      "update",
      "alpha",
      "--allow-audit-risk",
      "--plan-token",
      ordinary.data.planToken,
      "--apply",
      "--yes",
    ),
  ).toMatchObject({ code: 2, data: { code: "E_CONFLICT" } });
  expect(await readFile(path.join(hub, "history.jsonl"), "utf8")).toBe(before);
  expect(cli("update", "alpha", "--allow-audit-risk", ...apply).code).toBe(0);
  await expectOverride("update");
  expect(await readFile(path.join(hub, "skills", "alpha", "note.txt"), "utf8")).toBe(riskyNote);
});

it.each(["install", "update", "ingest"] as const)(
  "%s still blocks an incomplete audit with explicit acceptance",
  async (command) => {
    if (command === "update") expect(cli("install", source, "--apply", "--yes").code).toBe(0);
    await mkdir(path.join(source, "node_modules"));
    const args =
      command === "update"
        ? [
            command,
            "alpha",
            "--plan-token",
            cli(command, "alpha", "--allow-audit-risk").data.planToken,
          ]
        : [command, source];
    if (command !== "ingest") args.push("--apply", "--yes");
    const historyPath = path.join(hub, "history.jsonl");
    const before = command === "update" ? await readFile(historyPath, "utf8") : undefined;
    expectBlocked(cli(...args, "--allow-audit-risk"), false);
    if (before !== undefined) expect(await readFile(historyPath, "utf8")).toBe(before);
    else await expect(lstat(historyPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["check-updates", "list", "migrate-source", "rollback"])(
  "%s rejects the risk flag even when set to false",
  (command) => {
    expect(cli(command, "--allow-audit-risk=false")).toMatchObject({
      code: 3,
      data: { code: "E_CONFIG", message: expect.stringContaining("--allow-audit-risk") },
    });
  },
);

it("keeps a missing multilevel path local and resolves explicit GitHub subpaths", async () => {
  expect(cli("install", "vendor/missing/alpha")).toMatchObject({
    code: 3,
    data: { code: "E_PATH", details: { path: path.join(root, "vendor/missing/alpha") } },
  });
  await expect(lstat(env.M3_GIT_LOG!)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(
    path.join(bin, "git"),
    [
      "#!/bin/sh",
      'printf "%s\\n" "$@" >> "$M3_GIT_LOG"',
      "shift 4",
      'case "$1" in',
      '  clone) mkdir -p "$6/skills/alpha"; cp alpha/SKILL.md "$6/skills/alpha/SKILL.md"; cp alpha/SKILL.md "$6/SKILL.md" ;;',
      '  -C) case "$3" in checkout) exit 0 ;; rev-parse) printf "%s\\n" ' +
        "a".repeat(40) +
        " ;; *) exit 99 ;; esac ;;",
      "  *) exit 99 ;;",
      "esac",
    ].join("\n"),
  );
  expect(cli("install", "github:example/skills/skills/alpha", "--skill", "alpha")).toMatchObject({
    code: 0,
    data: {
      dryRun: true,
      items: [{ name: "alpha", source: expect.stringContaining("/skills/alpha") }],
    },
  });
  expect(await readFile(env.M3_GIT_LOG!, "utf8")).toContain(
    "https://github.com/example/skills.git\n",
  );
});

it.each([
  {
    from: "vercel-skills",
    file: ".skill-lock.json",
    format: "vercel-global",
    lock: {
      version: 3,
      skills: {
        alpha: {
          source: "example/skills",
          sourceType: "github",
          skillPath: "skills/alpha/SKILL.md",
          skillFolderHash: "vercel-hash",
        },
      },
    },
    externalHash: { kind: "skillFolderHash", value: "vercel-hash" },
  },
  {
    from: "vercel-skills",
    file: "skills-lock.json",
    format: "vercel-local",
    lock: {
      version: 2,
      skills: {
        alpha: {
          source: "example/skills",
          sourceType: "github",
          skillPath: "skills/alpha/SKILL.md",
          computedHash: "project-hash",
          computedHashScope: "skill-file",
        },
      },
    },
    externalHash: { kind: "computedHash", value: "project-hash", scope: "skill-file" },
  },
  {
    from: "skillshare",
    file: "skillshare.json",
    format: "skillshare",
    lock: {
      version: 1,
      entries: {
        alpha: {
          source: "https://github.com/example/skills",
          type: "github-subdir",
          subdir: "skills/alpha",
          tree_hash: "skillshare-hash",
        },
      },
    },
    externalHash: { kind: "tree_hash", value: "skillshare-hash" },
  },
])(
  "previews $format without writing to the test workspace",
  async ({ from, file, format, lock, externalHash }) => {
    const config = path.join(root, "test.yaml");
    await writeFile(config, "version: 1\ncanonical_dir: " + path.join(root, "canonical") + "\n");
    await mkdir(path.join(root, "canonical/alpha"), { recursive: true });
    await writeFile(
      path.join(root, "canonical/alpha/SKILL.md"),
      await readFile(path.join(source, "SKILL.md")),
    );
    await writeFile(
      path.join(hub, "managed-lock.json"),
      JSON.stringify({
        version: 1,
        skills: {
          alpha: {
            type: "local",
            path: source,
            subpath: ".",
            treeHash: "sha256:" + "b".repeat(64),
          },
        },
      }),
    );
    await writeFile(path.join(root, file), JSON.stringify(lock));
    const before = await snapshot(root);
    expect(cli("--config", config, "import-preview", "--from", from, "--file", file)).toMatchObject(
      {
        code: 0,
        data: {
          format,
          lockPath: path.join(root, file),
          issues: [],
          entries: [
            {
              name: "alpha",
              subpath: "skills/alpha",
              supported: true,
              externalHash,
              canonicalPresent: true,
              managedLocked: true,
              suggestedCommand: null,
            },
          ],
          summary: { total: 1, supported: 1, canonicalPresent: 1, managedLocked: 1 },
        },
      },
    );
    expect(await snapshot(root)).toEqual(before);
  },
);

it("rejects an unknown import source and missing option values", () => {
  for (const args of [["--from", "unknown"], ["--from"], ["--file"]]) {
    expect(cli("import-preview", ...args)).toMatchObject({ code: 3, data: { code: "E_CONFIG" } });
  }
});

it("defaults to the Vercel global lock and prints a read-only diagnostic", async () => {
  const before = await snapshot(root);
  const result = run(["import-preview"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("vercel-global");
  expect(result.stdout).toContain(path.join(root, "xdg/skills/.skill-lock.json"));
  expect(result.stdout).toContain("[missing_file]");
  expect(await snapshot(root)).toEqual(before);
});
