import { lstat } from "node:fs/promises";
import {
  catalogToSkillMetas,
  isArchivedSkill,
  loadHubConfig,
  readCatalog,
  resolveHubConfigPaths,
  scanSkills,
  type SkillMeta,
} from "@skill-hub/core";
import {
  SkillHubError,
  getDefaultHubHome,
  hubLayout,
  resolveAbsolutePath,
} from "@skill-hub/shared";

export async function loadHubSkills(options?: {
  catalogPath?: string;
  hubHome?: string;
  skillsDir?: string;
  configPath?: string;
  includeArchived?: boolean;
}): Promise<{ skills: SkillMeta[]; catalogPath: string; skillsDir: string }> {
  if (options?.configPath) await loadHubConfig(options.configPath);
  const layout = hubLayout(options?.hubHome ?? getDefaultHubHome());
  const catalogPath = options?.catalogPath
    ? resolveAbsolutePath(options.catalogPath)
    : layout.catalog;
  let catalogMissing = false;
  try {
    await lstat(catalogPath);
  } catch (err) {
    if (isMissingPathError(err)) {
      catalogMissing = true;
    } else {
      throw new SkillHubError({
        code: "E_PATH",
        message: `无法访问 catalog: ${catalogPath}`,
        details: { path: catalogPath },
        cause: err,
      });
    }
  }

  if (!catalogMissing) {
    // catalog 已存在时，格式或 schema 错误必须直接暴露，不能伪装成扫描成功。
    const catalog = await readCatalog(catalogPath);
    const skillsDir = options?.skillsDir ? resolveAbsolutePath(options.skillsDir) : layout.skills;
    const skills = catalogToSkillMetas(catalog, { includeArchived: options?.includeArchived });
    return { skills, catalogPath, skillsDir };
  }

  const skillsDir = options?.skillsDir
    ? resolveAbsolutePath(options.skillsDir)
    : resolveHubConfigPaths(await loadHubConfig(options?.configPath)).canonical_dir;
  try {
    const skills = await scanSkills(skillsDir);
    return {
      skills: options?.includeArchived ? skills : skills.filter((s) => !isArchivedSkill(s)),
      catalogPath,
      skillsDir,
    };
  } catch (err) {
    throw new SkillHubError({
      code: "E_INDEX",
      message: "无 catalog 且无法扫描 canonical skills，请先 ingest/index",
      details: { catalogPath, skills: skillsDir },
      cause: err,
    });
  }
}

function isMissingPathError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
