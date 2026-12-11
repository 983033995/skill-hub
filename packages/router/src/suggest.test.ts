import { describe, expect, it } from "vitest";
import { suggestSkillNames } from "./suggest.js";

describe("suggestSkillNames", () => {
  it("ranks normalized matches, prefixes and contained names ahead of token matches", () => {
    const skills = [
      { name: "unrelated", description: "chatcut plugin basics" },
      { name: "chatcut-inc:chatcut-plugin-basics" },
      { name: "chatcut-plugin-basics-guide" },
      { name: "chatcut-plugin-basics" },
      { name: "chatcut-plugin-basics" },
    ];
    expect(suggestSkillNames(" ＣＨＡＴＣＵＴ_plugin basics ", skills)).toEqual([
      "chatcut-plugin-basics",
      "chatcut-plugin-basics-guide",
      "chatcut-inc:chatcut-plugin-basics",
    ]);
    expect(suggestSkillNames("chatcut-plugin-basics", skills, 1)).toEqual([
      "chatcut-plugin-basics",
    ]);
  });

  it("recovers transpositions, deletions and substitutions", () => {
    const skills = [{ name: "runtime-skill" }, { name: "browse" }];
    expect(suggestSkillNames("jvaa", [{ name: "java" }])).toEqual(["java"]);
    for (const input of ["runtiem-skill", "runtme-skill", "runtixe-skill"]) {
      expect(suggestSkillNames(input, skills)).toEqual(["runtime-skill"]);
    }
  });

  it("fills remaining slots with BM25 metadata and omits unrelated or blank inputs", () => {
    const skills = [
      { name: "ffmpeg-guide", description: "local video" },
      { name: "media-transcode", keywords: ["ffmpeg"] },
      { name: "browser", description: "Capture a browser screenshot" },
      { name: "video-utils", description: "Convert local video using ffmpeg" },
    ];
    expect(suggestSkillNames("ffmpeg", skills)).toEqual([
      "ffmpeg-guide",
      "media-transcode",
      "video-utils",
    ]);
    expect(suggestSkillNames("xyzzy", skills)).toEqual([]);
    expect(suggestSkillNames(" _ ", skills)).toEqual([]);
    expect(suggestSkillNames("ffmpeg", skills, 0)).toEqual([]);
  });

  it("has a median lookup under 10 ms for a 200 skill catalog", () => {
    const skills = [
      ...Array.from({ length: 199 }, (_, index) => ({
        name: `catalog-skill-${String(index).padStart(3, "0")}`,
        description: `Handle catalog documents and indexed work item ${index}.`,
      })),
      { name: "catalog-render", description: "Render a catalog to a document." },
    ];
    const query = "catalog-rendre";
    expect(suggestSkillNames(query, skills)[0]).toBe("catalog-render");
    const timings = Array.from({ length: 5 }, () => {
      const start = performance.now();
      suggestSkillNames(query, skills);
      return performance.now() - start;
    }).sort((a, b) => a - b);
    expect(timings[2]).toBeLessThan(10);
  });
});
