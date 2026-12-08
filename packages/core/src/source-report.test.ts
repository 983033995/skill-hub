import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Content } from "./hash.js";
import { inspectManifest, type ManifestFsOps } from "./source-report.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "hub-core-source-report-")));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("inspectManifest identity checks", () => {
  it("detects 64-bit inode collisions that cast to the same JS number", async () => {
    const highInoA = 9007199254740992n;
    const highInoB = 9007199254740993n;
    expect(Number(highInoA)).toBe(Number(highInoB));

    const body = Buffer.from("---\nname: demo\ndescription: demo skill\n---\nBody\n", "utf8");
    const fsOps: ManifestFsOps = {
      async lstat() {
        return {
          dev: 1n,
          ino: highInoA,
          size: BigInt(body.length),
          ctimeNs: 100n,
          isFile: () => true,
        };
      },
      async realpath(dir) {
        return dir;
      },
      async open() {
        let readDone = false;
        return {
          async stat() {
            return {
              dev: 1n,
              ino: highInoB,
              size: BigInt(body.length),
              ctimeNs: 100n,
              isFile: () => true,
            };
          },
          async read(buffer, offset) {
            if (readDone) return { bytesRead: 0 };
            readDone = true;
            body.copy(buffer, offset);
            return { bytesRead: body.length };
          },
          async close() {},
        };
      },
    };

    await expect(inspectManifest("demo", "/virtual/demo", true, fsOps)).rejects.toThrow(
      "Skill 清单已替换",
    );
  });

  it("reads a normal SKILL.md copy deterministically", async () => {
    const root = await makeTempDir();
    const skillDir = path.join(root, "demo");
    await mkdir(skillDir, { recursive: true });
    const content = "---\nname: demo\ndescription: normal copy\n---\nHello\n";
    await writeFile(path.join(skillDir, "SKILL.md"), content);

    await expect(inspectManifest("demo", skillDir, true)).resolves.toBe(sha256Content(content));
  });

  it("rejects manifest file replacement and parent directory symlink swap before open", async () => {
    const root = await makeTempDir();
    const copyDir = path.join(root, "copy-dir");
    const altDir = path.join(root, "alt-dir");
    const victimDir = path.join(root, "victim");
    const replacementDir = path.join(root, "replacement");
    await mkdir(copyDir, { recursive: true });
    await mkdir(altDir, { recursive: true });
    await mkdir(victimDir, { recursive: true });
    await mkdir(replacementDir, { recursive: true });

    const originalBody = "---\nname: demo\ndescription: original\n---\nA\n";
    const swappedBody = "---\nname: demo\ndescription: swapped\n---\nB\n";
    await writeFile(path.join(copyDir, "SKILL.md"), originalBody);
    await writeFile(path.join(altDir, "SKILL.md"), swappedBody);
    await writeFile(path.join(victimDir, "SKILL.md"), originalBody);
    await writeFile(path.join(replacementDir, "SKILL.md"), swappedBody);

    let swappedFile = false;
    const fileSwapOps: ManifestFsOps = {
      lstat,
      realpath,
      async open(filePath, flags) {
        if (!swappedFile && filePath === path.join(copyDir, "SKILL.md")) {
          swappedFile = true;
          await rename(path.join(altDir, "SKILL.md"), filePath);
        }
        return open(filePath, flags);
      },
    };
    await expect(inspectManifest("demo", copyDir, true, fileSwapOps)).rejects.toThrow(
      "Skill 清单已替换",
    );

    let swappedParent = false;
    const parentSwapOps: ManifestFsOps = {
      lstat,
      realpath,
      async open(filePath, flags) {
        if (!swappedParent && filePath === path.join(victimDir, "SKILL.md")) {
          swappedParent = true;
          await rm(victimDir, { recursive: true, force: true });
          await symlink(replacementDir, victimDir);
        }
        return open(filePath, flags);
      },
    };
    await expect(inspectManifest("demo", victimDir, true, parentSwapOps)).rejects.toThrow(
      "Skill 清单已替换",
    );
  });
});
