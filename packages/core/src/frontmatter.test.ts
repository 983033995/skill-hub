import { describe, expect, it } from "vitest";
import { asString, asStringArray, splitFrontmatter } from "./frontmatter.js";

function skill(yaml: string): string {
  return `---\n${yaml}---\n\n# Body\n`;
}

describe("splitFrontmatter", () => {
  it("reads nested metadata, block scalars and lists without changing the body", () => {
    const raw = `name: demo
description: |-
  第一行: detail
  second line
summary: >-
  first line
  第二行
keywords: ["a,b", 中文, true]
metadata:
  skill-hub-core:
    - "简介"
    - setup
  name: nested-name
`;
    expect(splitFrontmatter(skill(raw))).toEqual({
      data: {
        name: "demo",
        description: "第一行: detail\nsecond line",
        summary: "first line 第二行",
        keywords: ["a,b", "中文", true],
        metadata: { "skill-hub-core": ["简介", "setup"], name: "nested-name" },
      },
      body: "\n# Body\n",
      strictYaml: true,
    });
  });

  it("accepts an empty block with BOM and CRLF", () => {
    expect(splitFrontmatter("\uFEFF---\r\n---\r\nBody\r\n")).toEqual({
      data: {},
      body: "Body\r\n",
      strictYaml: true,
    });
  });

  it("keeps body-only Markdown unchanged", () => {
    expect(splitFrontmatter("# Body\n---\n")).toEqual({ data: {}, body: "# Body\n---\n" });
  });

  it("removes prototype keys from maps at any depth, including maps in arrays", () => {
    const raw = `name: demo
"__proto__": { inherited: true }
constructor: removed
metadata:
  prototype: removed
  items:
    - __proto__: { inherited: true }
      constructor: removed
      prototype: removed
      keep: value
`;
    const { data } = splitFrontmatter(skill(raw));
    expect(data).toStrictEqual({ name: "demo", metadata: { items: [{ keep: "value" }] } });
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
    expect(Object.hasOwn(data, "__proto__")).toBe(false);
  });

  it("recovers a legacy unquoted description without dropping nested metadata", () => {
    const raw = `name: demo
description: 使用说明: do this # comment
metadata:
  skill-hub-core: true
  prototype: removed
`;
    expect(splitFrontmatter(skill(raw))).toEqual({
      data: {
        name: "demo",
        description: "使用说明: do this",
        metadata: { "skill-hub-core": true },
      },
      body: "\n# Body\n",
      strictYaml: false,
    });
  });

  it.each([
    ["list root", "- first\n"],
    ["scalar root", "skill\n"],
    ["explicit null root", "null\n"],
    ["duplicate keys", "name: one\nname: two\n"],
    ["custom tag", "description: !!js/function noop: text\n"],
    ["tag outside the core schema", "metadata: !!timestamp 2026-12-11\n"],
    ["recursive alias", "metadata: &loop { self: *loop }\n"],
    ["malformed flow collection", "description: [oops: broken\n"],
    ["nested invalid scalar", "metadata:\n  description: bad: value\n"],
    ["duplicate keys with legacy description", "description: old: text\nname: one\nname: two\n"],
    ["custom tag with legacy description", "description: old: text\nmetadata: !unknown x\n"],
  ])("rejects %s as E_PARSE", (_reason, raw) => {
    expect(() => splitFrontmatter(skill(raw))).toThrow(
      expect.objectContaining({ code: "E_PARSE" }),
    );
  });

  it("rejects an unclosed block as E_PARSE", () => {
    expect(() => splitFrontmatter("---\nname: demo\n")).toThrow(
      expect.objectContaining({ code: "E_PARSE" }),
    );
  });
});

describe("frontmatter value helpers", () => {
  it("retains string coercion and filters unsupported or empty array items", () => {
    expect(asString(false)).toBe("false");
    expect(asString({ key: true })).toBeUndefined();
    expect(asStringArray(["", null, 0, false, "中文", {}])).toEqual(["0", "false", "中文"]);
    expect(asStringArray([null, ""])).toBeUndefined();
    expect(asStringArray("not a list")).toBeUndefined();
  });
});
