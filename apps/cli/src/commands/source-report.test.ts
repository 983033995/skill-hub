import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectCatalogPair, quoteShellArg, type CatalogFsOps } from "./source-report.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "hub-source-report-unit-")));
  tempDirs.push(dir);
  return dir;
}

function makeValidCatalogJson(skillPath: string): string {
  return JSON.stringify({
    version: 1,
    updatedAt: "2026-12-08T00:00:00.000Z",
    skills: {
      demo: {
        name: "demo",
        description: "demo skill",
        path: skillPath,
        hash: "hash-demo",
      },
    },
  });
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("source-report catalog identity and shell quoting", () => {
  it("distinguishes 64-bit inodes that collide when cast to JS number", async () => {
    const highInoA = 9007199254740992n;
    const highInoB = 9007199254740993n;
    expect(Number(highInoA)).toBe(Number(highInoB));

    const validJson = makeValidCatalogJson("/tmp/demo");
    const customPath = "/virtual/custom/catalog.json";
    const defaultPath = "/virtual/default/catalog.json";

    const fsOps: CatalogFsOps = {
      async lstat(filePath) {
        if (filePath === customPath) {
          return { dev: 1n, ino: highInoA, isFile: () => true, isSymbolicLink: () => false };
        }
        return { dev: 1n, ino: highInoB, isFile: () => true, isSymbolicLink: () => false };
      },
      async stat(filePath) {
        return fsOps.lstat(filePath, { bigint: true });
      },
      async realpath(filePath) {
        return filePath;
      },
      async open(filePath) {
        const isCustom = filePath === customPath;
        return {
          async stat() {
            return {
              dev: 1n,
              ino: isCustom ? highInoA : highInoB,
              isFile: () => true,
              isSymbolicLink: () => false,
            };
          },
          async readFile() {
            return isCustom ? validJson : "{corrupt";
          },
          async close() {},
        };
      },
    };

    const result = await inspectCatalogPair(
      { catalogPath: customPath, defaultCatalogPath: defaultPath, hasCustomCatalog: true },
      fsOps,
    );

    expect(result.sameCatalog).toBe(false);
    expect(result.targetInfo.status).toBe("present");
    expect(result.targetInfo.ino).toBe(highInoA);
    expect(result.defaultInfo.status).toBe("unknown");
    expect(result.defaultInfo.code).toBe("E_PARSE");
    expect(result.defaultInfo.ino).toBe(highInoB);
  });

  it("leaves dev/ino null when a parent symlink switches before open and fails with ENOENT", async () => {
    const root = await makeTempDir();
    const defaultHome = path.join(root, "default-home");
    const emptyHome = path.join(root, "empty-home");
    const aliasHome = path.join(root, "alias-home");
    const defaultCatalog = path.join(defaultHome, "catalog.json");
    const aliasCatalog = path.join(aliasHome, "catalog.json");

    await mkdir(defaultHome, { recursive: true });
    await mkdir(emptyHome, { recursive: true });
    await writeFile(defaultCatalog, makeValidCatalogJson(path.join(root, "skills", "demo")));
    await symlink(defaultHome, aliasHome);

    let switched = false;
    const fsOps: CatalogFsOps = {
      lstat,
      stat,
      realpath,
      async open(filePath, flags) {
        if (!switched && filePath === aliasCatalog) {
          switched = true;
          await rm(aliasHome);
          await symlink(emptyHome, aliasHome);
        }
        return open(filePath, flags);
      },
    };

    const result = await inspectCatalogPair(
      { catalogPath: aliasCatalog, defaultCatalogPath: defaultCatalog, hasCustomCatalog: true },
      fsOps,
    );

    expect(result.sameCatalog).toBe(false);
    expect(result.targetInfo.dev).toBeNull();
    expect(result.targetInfo.ino).toBeNull();
    expect(result.targetInfo.status).toBe("unknown");
    expect(result.defaultInfo.status).toBe("present");
    expect(result.defaultInfo.issue).toBeNull();
  });

  it("still distinguishes a valid opened handle if the parent symlink switches after open", async () => {
    const root = await makeTempDir();
    const otherHome = path.join(root, "other-home");
    const defaultHome = path.join(root, "default-home");
    const aliasHome = path.join(root, "alias-home");
    const defaultCatalog = path.join(defaultHome, "catalog.json");
    const aliasCatalog = path.join(aliasHome, "catalog.json");

    await mkdir(otherHome, { recursive: true });
    await mkdir(defaultHome, { recursive: true });
    await writeFile(
      path.join(otherHome, "catalog.json"),
      makeValidCatalogJson(path.join(root, "skills", "demo")),
    );
    await writeFile(defaultCatalog, "{corrupt");
    await symlink(otherHome, aliasHome);

    let switched = false;
    const fsOps: CatalogFsOps = {
      lstat,
      stat,
      realpath,
      async open(filePath, flags) {
        const handle = await open(filePath, flags);
        if (!switched && filePath === aliasCatalog) {
          switched = true;
          await rm(aliasHome);
          await symlink(defaultHome, aliasHome);
        }
        return handle;
      },
    };

    const result = await inspectCatalogPair(
      { catalogPath: aliasCatalog, defaultCatalogPath: defaultCatalog, hasCustomCatalog: true },
      fsOps,
    );

    expect(result.sameCatalog).toBe(false);
    expect(result.targetInfo.status).toBe("present");
    expect(result.defaultInfo.status).toBe("unknown");
    expect(result.defaultInfo.code).toBe("E_PARSE");
  });

  it("reads a hardlinked corrupt default catalog inode only once", async () => {
    const root = await makeTempDir();
    const defaultCatalog = path.join(root, "catalog.json");
    const hardlinkCatalog = path.join(root, "hardlink-catalog.json");
    const validJson = makeValidCatalogJson(path.join(root, "skills", "demo"));

    await writeFile(defaultCatalog, "{broken");
    await link(defaultCatalog, hardlinkCatalog);

    let openCalls = 0;
    const fsOps: CatalogFsOps = {
      lstat,
      stat,
      realpath,
      async open(filePath, flags) {
        openCalls += 1;
        const handle = await open(filePath, flags);
        return {
          stat: (opts) => handle.stat(opts),
          readFile: (encoding) => handle.readFile(encoding),
          async close() {
            await handle.close();
            // Even if repaired in-place on disk right after close, same inode must not be read twice.
            await writeFile(defaultCatalog, validJson);
          },
        };
      },
    };

    const result = await inspectCatalogPair(
      { catalogPath: hardlinkCatalog, defaultCatalogPath: defaultCatalog, hasCustomCatalog: true },
      fsOps,
    );

    expect(openCalls).toBe(1);
    expect(result.sameCatalog).toBe(true);
    expect(result.defaultInfo).toBe(result.targetInfo);
    expect(typeof result.targetInfo.dev).toBe("bigint");
    expect(typeof result.targetInfo.ino).toBe("bigint");
    expect(result.targetInfo.status).toBe("unknown");
    expect(result.targetInfo.code).toBe("E_PARSE");
  });

  it("quotes catalog paths safely for shell copy-paste", () => {
    expect(quoteShellArg("/tmp/simple/catalog.json")).toBe("/tmp/simple/catalog.json");
    expect(quoteShellArg("/tmp/folder with space/catalog.json")).toBe(
      "'/tmp/folder with space/catalog.json'",
    );
    expect(quoteShellArg("/tmp/it's a folder/catalog.json")).toBe(
      "'/tmp/it'\\''s a folder/catalog.json'",
    );
    expect(quoteShellArg("$HOME/semi;colon`tick`")).toBe("'$HOME/semi;colon`tick`'");
    expect(quoteShellArg("")).toBe("''");
  });
});
