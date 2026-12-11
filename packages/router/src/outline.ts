import { splitFrontmatter } from "@skill-hub/core";
import { SkillHubError } from "@skill-hub/shared";

export interface SkillSection {
  id: string;
  slug: string;
  title: string;
  level: number;
  /** UTF-16 offsets in the original file, including any frontmatter and BOM. */
  offset: number;
  endOffset: number;
  chars: number;
}

export interface SkillOutline {
  lead: string;
  sections: SkillSection[];
  coreSections: Array<SkillSection & { body: string }>;
}

const LEAD_LIMIT = 1500;

function scanOutline(raw: string) {
  const { data, body } = splitFrontmatter(raw);
  const bodyOffset = raw.length - body.length;
  const sections: SkillSection[] = [];
  const ancestors: SkillSection[] = [];
  const selectors = new Map<string, SkillSection>();
  const nextSuffix = new Map<string, number>();
  let fence: string | undefined;
  let leadStart: number | undefined;
  let leadEnd = 0;
  let leadEnded = false;

  function closeSection(section: SkillSection, endOffset: number) {
    section.endOffset = endOffset;
    section.chars = endOffset - section.offset;
  }

  for (let start = 0; start < body.length;) {
    const newline = body.indexOf("\n", start);
    const end = newline < 0 ? body.length : newline;
    const line = body.slice(start, end).replace(/\r$/, "");
    const offset = bodyOffset + start;
    start = end + 1;

    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/s.exec(line);
    if (fence) {
      if (
        marker &&
        marker[1]![0] === fence[0] &&
        marker[1]!.length >= fence.length &&
        /^[ \t]*$/.test(marker[2]!)
      )
        fence = undefined;
      continue;
    }
    if (marker && (marker[1]![0] === "~" || !marker[2]!.includes("`"))) {
      fence = marker[1];
      leadEnded ||= leadStart !== undefined;
      continue;
    }

    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/s.exec(line);
    if (!heading) {
      if (!leadEnded && line.trim()) {
        leadStart ??= offset;
        leadEnd = offset + line.length;
      } else if (leadStart !== undefined) {
        leadEnded = true;
      }
      continue;
    }
    leadEnded ||= leadStart !== undefined;
    const level = heading[1]!.length;
    const title = (heading[2] ?? "")
      .trimEnd()
      .replace(/(?:^|[ \t])#+$/, "")
      .trim();
    const base =
      title
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
        .replace(/^-|-$/g, "") || "section";
    let slug = base;
    let suffix = nextSuffix.get(base) ?? 2;
    while (selectors.has(slug)) slug = base + "-" + suffix++;
    nextSuffix.set(base, suffix);
    const section = {
      id: "section:" + (sections.length + 1),
      slug,
      title,
      level,
      offset,
      endOffset: 0,
      chars: 0,
    };
    while (ancestors.length && ancestors[ancestors.length - 1]!.level >= level) {
      closeSection(ancestors.pop()!, offset);
    }
    ancestors.push(section);
    sections.push(section);
    selectors.set(section.id, section);
    selectors.set(slug, section);
  }
  for (const section of ancestors) closeSection(section, raw.length);

  let lead =
    leadStart === undefined
      ? ""
      : raw.slice(leadStart, Math.min(leadEnd, leadStart + LEAD_LIMIT)).trim();
  // The source is valid Unicode; a final high surrogate can only come from clipping.
  const last = lead.charCodeAt(lead.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) lead = lead.slice(0, -1);
  return { data, sections, selectors, lead };
}

export function buildSkillOutline(raw: string): SkillOutline {
  const { data, sections, selectors, lead } = scanOutline(raw);
  const metadata = data.metadata;
  const declared =
    metadata && typeof metadata === "object"
      ? (metadata as Record<string, unknown>)["skill-hub-core"]
      : undefined;
  const core = new Set<SkillSection>();
  for (const selector of Array.isArray(declared) ? declared : [declared]) {
    const section = typeof selector === "string" ? selectors.get(selector.trim()) : undefined;
    if (section) core.add(section);
  }
  return {
    lead,
    sections,
    coreSections: Array.from(core, (section) => ({
      ...section,
      body: raw.slice(section.offset, section.endOffset),
    })),
  };
}

export function extractSkillSection(
  raw: string,
  selector: string,
): SkillSection & { body: string } {
  const { sections, selectors } = scanOutline(raw);
  const section = selectors.get(selector.trim());
  if (!section) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: "未找到指定的 Skill 章节",
      details: { sections },
    });
  }
  return { ...section, body: raw.slice(section.offset, section.endOffset) };
}
