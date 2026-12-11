import { SkillHubError } from "@skill-hub/shared";
import { parseDocument, type ParseOptions, type SchemaOptions } from "yaml";

export interface FrontmatterResult {
  data: Record<string, unknown>;
  body: string;
  /** 无 frontmatter 时省略；历史 description 修复成功时为 false。 */
  strictYaml?: boolean;
}

const yamlOptions: ParseOptions & SchemaOptions = {
  schema: "core",
  uniqueKeys: true,
  stringKeys: true,
  resolveKnownTags: false,
  merge: false,
  prettyErrors: false,
};

const blockedKeys = new Set(["__proto__", "constructor", "prototype"]);

/**
 * 解析 `---\n...\n---\nbody`；无 frontmatter 时返回空 data。
 */
export function splitFrontmatter(raw: string): FrontmatterResult {
  const text = raw.replace(/^\uFEFF/, "");
  const open = /^---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!open) return { data: {}, body: text };

  const afterOpen = text.slice(open[0].length);
  const close = /^---[ \t]*(?:\r?\n|$)/m.exec(afterOpen);
  if (!close) {
    throw new SkillHubError({ code: "E_PARSE", message: "SKILL.md frontmatter 未正确闭合" });
  }

  const block = afterOpen.slice(0, close.index);
  const body = afterOpen.slice(close.index + close[0].length);
  let document = parseDocument(block, yamlOptions);
  let strictYaml = true;
  // parseDocument 使用与 parse 相同的解析器，并允许在转成对象之前拒绝未知标签警告。
  if (document.errors.length && !document.warnings.length) {
    const repaired = repairLegacyDescription(block, document.errors);
    if (repaired !== undefined) {
      document = parseDocument(repaired, yamlOptions);
      strictYaml = false;
    }
  }

  const diagnostic = document.errors[0] ?? document.warnings[0];
  if (diagnostic) {
    throw new SkillHubError({
      code: "E_PARSE",
      message: "SKILL.md frontmatter 包含无效 YAML",
      details: { yamlCode: diagnostic.code },
    });
  }
  if (document.contents === null) return { data: {}, body, strictYaml };

  let data: unknown;
  try {
    data = document.toJS({
      // frontmatter 必须能作为普通数据树交付，禁止别名引入环或展开。
      maxAliasCount: 0,
      reviver: (key, value) =>
        typeof key === "string" && blockedKeys.has(key) ? undefined : value,
    });
  } catch {
    throw new SkillHubError({ code: "E_PARSE", message: "SKILL.md frontmatter 无法转换为数据" });
  }
  if (
    typeof data !== "object" ||
    data === null ||
    Object.getPrototypeOf(data) !== Object.prototype
  ) {
    throw new SkillHubError({ code: "E_PARSE", message: "SKILL.md frontmatter 顶层必须为映射" });
  }
  return { data: data as Record<string, unknown>, body, strictYaml };
}

function repairLegacyDescription(
  block: string,
  errors: ReturnType<typeof parseDocument>["errors"],
): string | undefined {
  // 仅兼容顶层、单行、未加引号的 description；其余 YAML 仍须通过全量校验。
  const line = /^(description:[ \t]+)([^\r\n]+)/m.exec(block);
  if (!line) return undefined;

  const valueStart = line.index + line[1]!.length;
  const lineEnd = line.index + line[0].length;
  const value = line[2]!.replace(/[ \t]+#.*$/, "").trim();
  if (!/:(?:[ \t]|$)/.test(value) || /^[\s"'[\]{},#&*!|>%@`]|^[-?:](?:[ \t]|$)/.test(value)) {
    return undefined;
  }
  if (
    !errors.every(
      ({ code, pos }) =>
        (code === "BLOCK_AS_IMPLICIT_KEY" || code === "MULTILINE_IMPLICIT_KEY") &&
        pos[0] >= valueStart &&
        pos[0] < lineEnd,
    )
  ) {
    return undefined;
  }

  return block.slice(0, valueStart) + JSON.stringify(value) + block.slice(lineEnd);
}

export function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.map((v) => asString(v)).filter((v): v is string => Boolean(v));
  return out.length > 0 ? out : undefined;
}
