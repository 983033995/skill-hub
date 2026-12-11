import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { lintSkills } from "./lint.js";

describe("skill lint", () => {
  it("checks source frontmatter, body limits, links, directory size and similar descriptions", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-lint-"));
    try {
      const input = [
        { name: "alpha", path: path.join(root, "alpha") },
        { name: "beta", path: path.join(root, "beta") },
      ];
      for (const item of input) await mkdir(item.path);
      await writeFile(path.join(root, "outside.md"), "outside");
      await symlink(path.join(root, "outside.md"), path.join(input[0]!.path, "redirect.md"));
      await writeFile(path.join(input[0]!.path, "big.bin"), "");
      await truncate(path.join(input[0]!.path, "big.bin"), 16 * 1024 * 1024 + 1);
      await writeFile(path.join(input[0]!.path, "present (v1).md"), "");
      await writeFile(
        path.join(input[0]!.path, "SKILL.md"),
        [
          "---",
          "name: BadName",
          "description: Similar: one two three four five six",
          "---",
          "[missing](missing.md) [out](%2e%2e/outside.md) [link](redirect.md)",
          "[working](present%20(v1).md) [external](https://example.org) [anchor](#a)",
          "[reference][ref]",
          "[ref]: <another missing.md>",
          "```md",
          "[example](ignored.md)",
          "```",
          ...Array(501).fill("body"),
        ].join("\n"),
      );
      await writeFile(
        path.join(input[1]!.path, "SKILL.md"),
        '---\nname: beta\ndescription: "Similar: one two three four five six"\n---\nDone.\n',
      );
      const report = await lintSkills(input, { name: "alpha" });
      const findings = report.items[0]!.findings;
      expect(findings.map((finding) => finding.code)).toEqual([
        "L001",
        "L003",
        "L004",
        "L005",
        "L005",
        "L005",
        "L005",
        "L006",
        "L007",
        "L008",
      ]);
      expect(findings.filter(({ code }) => code === "L005").map(({ target }) => target)).toEqual([
        "missing.md",
        "%2e%2e/outside.md",
        "redirect.md",
        "another missing.md",
      ]);
      expect(findings.find(({ code }) => code === "L007")).toMatchObject({
        severity: "info",
        relatedName: "beta",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports missing declarations and rejects non-skill links without reading them", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-lint-"));
    try {
      const file = path.join(root, "SKILL.md");
      await writeFile(file, "No frontmatter.\n");
      const input = [{ name: "missing", path: root }];
      expect((await lintSkills(input)).items[0]!.findings.map(({ code }) => code)).toEqual([
        "L001",
        "L002",
      ]);
      await rm(file);
      await symlink(path.join(root, "..", "secret.md"), file);
      const report = await lintSkills(input);
      expect(report.items[0]!.issue?.code).toBe("E_PATH");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
