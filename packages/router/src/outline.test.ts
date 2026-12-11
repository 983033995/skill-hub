import { describe, expect, it } from "vitest";
import { buildSkillOutline, extractSkillSection } from "./outline.js";

describe("Skill outlines", () => {
  it("uses raw UTF-16 offsets across BOM/CRLF and keeps child sections in parent text", () => {
    const raw = [
      "\uFEFF---",
      "name: alpha",
      "description: |",
      "  # frontmatter",
      "---",
      "",
      "简介🙂",
      "第二行",
      "",
      "不属于首段",
      "",
      "# 中文标题 ###",
      "父节",
      "",
      "  ## 子节",
      "子节正文",
      "# 中文标题",
      "结尾",
      "",
    ].join("\r\n");
    const outline = buildSkillOutline(raw);
    expect(outline.lead).toBe("简介🙂\r\n第二行");
    expect(outline.sections.map(({ slug, title, level }) => ({ slug, title, level }))).toEqual([
      { slug: "中文标题", title: "中文标题", level: 1 },
      { slug: "子节", title: "子节", level: 2 },
      { slug: "中文标题-2", title: "中文标题", level: 1 },
    ]);
    const [parent, child, last] = outline.sections;
    expect(parent).toMatchObject({
      offset: raw.indexOf("# 中文标题"),
      endOffset: last!.offset,
      chars: last!.offset - raw.indexOf("# 中文标题"),
    });
    expect(child!.offset).toBe(raw.indexOf("  ## 子节"));
    expect(last!.endOffset).toBe(raw.length);
    expect(extractSkillSection(raw, parent!.id).body).toBe(raw.slice(parent!.offset, last!.offset));
    expect(extractSkillSection(raw, "子节").body).toBe("  ## 子节\r\n子节正文\r\n");
  });

  it("ignores headings in both fence types and only closes a matching, long-enough fence", () => {
    const raw = [
      "````md",
      "# hidden",
      "```",
      "~~~",
      "## still hidden",
      "```` trailing",
      "````",
      "# Visible",
      "   ~~~ info",
      "# inside tilde",
      "   ~~~~ ",
      "####### Not ATX",
      "    # indented code",
      "##No space",
      "###### Deep",
      "##",
      "   # Last",
      "~~~",
      "# unclosed",
    ].join("\n");
    expect(buildSkillOutline(raw).sections.map(({ title }) => title)).toEqual([
      "Visible",
      "Deep",
      "",
      "Last",
    ]);
  });

  it("inlines each declared core section once and lists available selectors on a miss", () => {
    const raw = [
      "---",
      "metadata:",
      "  skill-hub-core: [guard, guard, missing]",
      "---",
      "# Guard",
      "Read me",
      "## Child",
      "child detail",
      "# Extra",
      "read separately",
    ].join("\n");
    const outline = buildSkillOutline(raw);
    expect(outline.coreSections).toEqual([
      { ...outline.sections[0], body: "# Guard\nRead me\n## Child\nchild detail\n" },
    ]);
    expect(() => extractSkillSection(raw, "missing")).toThrow(
      expect.objectContaining({
        code: "E_NOT_FOUND",
        details: { sections: outline.sections },
      }),
    );
  });

  it("bounds the lead without cutting a surrogate pair and makes identifiers unambiguous", () => {
    const raw = `${"a".repeat(1499)}🙂 tail\n\n# Word\n# Word 2\n# Word\n# Word`;
    const outline = buildSkillOutline(raw);
    expect(outline.lead).toBe("a".repeat(1499));
    expect(outline.sections.map(({ slug }) => slug)).toEqual([
      "word",
      "word-2",
      "word-3",
      "word-4",
    ]);
    expect(() => extractSkillSection("No headings", "missing")).toThrow(
      expect.objectContaining({ code: "E_NOT_FOUND", details: { sections: [] } }),
    );
  });

  it("uses the first paragraph after an opening heading when there is no preamble", () => {
    expect(
      buildSkillOutline("# Title\n\nDescription here\nwith two lines\n\nLonger explanation.").lead,
    ).toBe("Description here\nwith two lines");
  });
});
