import path from "node:path";
import type { SkillMeta } from "@skill-hub/core";
import { SkillHubError } from "@skill-hub/shared";
import { suggestSkillNames } from "../suggest.js";
import { loadTaxonomy, tagSkill, type SkillTag } from "../taxonomy.js";
import { loadHubSkills } from "./load.js";

export async function skillFetch(options: {
  name: string;
  maxChars?: number;
  offset?: number;
  catalogPath?: string;
  taxonomyPath?: string;
}): Promise<{
  name: string;
  path: string;
  hash?: string;
  description?: string;
  provenance?: SkillMeta["provenance"];
  tags: SkillTag[];
  skillMdPath: string;
  body: string;
  truncated: boolean;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
}> {
  const name = options.name.trim();
  if (!name) {
    throw new SkillHubError({ code: "E_CONFIG", message: "skill_fetch 需要 name" });
  }

  const { skills } = await loadHubSkills({ catalogPath: options.catalogPath });
  const meta = skills.find((s) => s.name === name);
  if (!meta) {
    throw new SkillHubError({
      code: "E_NOT_FOUND",
      message: `skill 不存在: ${name}`,
      details: { name, suggestions: suggestSkillNames(name, skills) },
    });
  }

  // Runtime uses loadHubSkills via the public Hub service entry point.
  const { skillRead } = await import("../runtime.js");
  const read = await skillRead({
    name,
    file: "SKILL.md",
    mode: "full",
    offset: options.offset,
    // 保持旧接口的默认首段大小；skill_read 本身的默认值为 20_000。
    maxChars: options.maxChars ?? 50_000,
    catalogPath: options.catalogPath,
  });

  const taxonomy = await loadTaxonomy({ path: options.taxonomyPath });

  return {
    name: meta.name,
    path: meta.path,
    hash: read.hash,
    description: meta.description,
    provenance: meta.provenance,
    tags: tagSkill(meta, taxonomy),
    skillMdPath: path.join(meta.path, read.file),
    body: read.body,
    truncated: read.truncated,
    offset: read.offset,
    nextOffset: read.nextOffset,
    totalChars: read.totalChars,
  };
}
