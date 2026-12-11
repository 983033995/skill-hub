/** 物化 Skill 全目录；冲突默认保留原件，替换前归档且失败恢复。 */
import { lstat, mkdir, mkdtemp, rename, rm, realpath } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SkillHubError, normalizeSkillName, resolveAbsolutePath } from "@skill-hub/shared";
import { hashSkillTree } from "./tree.js";
import { parseSkillMd } from "./parse.js";
import {
  assertManagedAudit,
  createManagedAuditGate,
  isManagedAuditBlock,
  recheckAuditedTree,
  type ManagedAuditSummary,
} from "./managed/audit-gate.js";
import { copySkillTree } from "./managed/canonical.js";
import type { SkillMeta } from "./types.js";

export interface MaterializeOptions {
  force?: boolean;
  dryRun?: boolean;
  backupDir?: string;
  allowAuditRisk?: boolean;
  /** Optional fingerprints captured by the caller when resolving source conflicts. */
  expectedTreeHashes?: ReadonlyMap<string, string>;
}
export interface MaterializeResult {
  canonicalDir: string;
  copied: string[];
  skipped: Array<{ name: string; reason: string }>;
  failed: Array<{ name: string; error: string }>;
  backups: Array<{ name: string; path: string }>;
  skills: SkillMeta[];
  audit: ManagedAuditSummary[];
}

async function existingTarget(dest: string) {
  return lstat(dest).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
}

async function parseStaged(staged: string, meta: SkillMeta) {
  const options = { provenance: meta.provenance, source: meta.source };
  try {
    return await parseSkillMd(path.join(staged, "SKILL.md"), options);
  } catch (err) {
    if (!(err instanceof SkillHubError) || (err.cause as NodeJS.ErrnoException)?.code !== "ENOENT")
      throw err;
    return parseSkillMd(path.join(staged, "skill.md"), options);
  }
}

export async function materializeToCanonical(
  skills: SkillMeta[],
  canonicalDir: string,
  options: MaterializeOptions = {},
): Promise<MaterializeResult> {
  const destRoot = resolveAbsolutePath(canonicalDir);
  const result: MaterializeResult = {
    canonicalDir: destRoot,
    copied: [],
    skipped: [],
    failed: [],
    backups: [],
    skills: [],
    audit: [],
  };
  const gate = createManagedAuditGate(options.allowAuditRisk);
  const seen = new Set<string>();
  const entries = skills.map((meta) => {
    const name = normalizeSkillName(meta.name);
    if (seen.has(name))
      throw new SkillHubError({ code: "E_CONFLICT", message: `重复物化名称: ${name}` });
    seen.add(name);
    return { name, meta, src: resolveAbsolutePath(meta.path), dest: path.join(destRoot, name) };
  });
  const audits = new Map<string, ManagedAuditSummary>();
  for (const { name, src, meta } of entries) {
    const audit = await gate.inspect({
      name,
      path: src,
      treeHash: options.expectedTreeHashes?.get(meta.path),
    });
    audits.set(name, audit);
    result.audit.push(audit);
  }
  if (!options.dryRun) assertManagedAudit(result.audit);

  const stages: string[] = [];
  const prepared: Array<{
    name: string;
    dest: string;
    staged: string;
    meta: SkillMeta;
    existing: Awaited<ReturnType<typeof existingTarget>>;
    audit: ManagedAuditSummary;
  }> = [];
  const reportFailure = (name: string, error: unknown) => {
    if (isManagedAuditBlock(error)) throw error;
    result.failed.push({ name, error: error instanceof Error ? error.message : String(error) });
  };

  try {
    // Finish the entire staging/audit pass before publishing any candidate.
    for (const { name, src, dest, meta } of entries) {
      const audit = audits.get(name)!;
      if (audit.blocked) continue;
      try {
        assertSkillInsideCanonical(dest, destRoot);
        const sourceReal = await realpath(src);
        const existing = await existingTarget(dest);
        if (existing?.isSymbolicLink())
          throw new Error(`canonical 目标是 symlink，拒绝穿透写入: ${dest}`);
        const samePath = existing && (await realpath(dest)) === sourceReal;
        const same =
          samePath || (existing?.isDirectory() && (await hashSkillTree(dest)) === audit.treeHash);
        if (same || (existing && !options.force)) {
          if (same) {
            if (!options.dryRun) await gate.verify(dest, audit);
            result.skills.push({ ...meta, path: dest });
          }
          result.skipped.push({
            name,
            reason: samePath
              ? "源已在 canonical"
              : same
                ? "canonical 全目录内容相同"
                : "canonical 内容冲突：保留原件，需明确选择版本",
          });
          continue;
        }
        if (options.dryRun) {
          result.copied.push(name);
          result.skills.push({ ...meta, path: dest });
          continue;
        }
        const rel = path.relative(sourceReal, destRoot);
        if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)))
          throw new Error("canonical 不得位于导入源内部");
        await mkdir(destRoot, { recursive: true });
        const canonicalReal = await realpath(destRoot);
        const realRel = path.relative(sourceReal, canonicalReal);
        if (realRel === "" || (!realRel.startsWith("..") && !path.isAbsolute(realRel)))
          throw new Error("canonical 不得位于导入源内部");
        const stage = await mkdtemp(path.join(destRoot, ".ingest-"));
        stages.push(stage);
        const staged = path.join(stage, "skill");
        await copySkillTree(src, staged);
        await gate.verify(staged, audit);
        prepared.push({
          name,
          dest,
          staged,
          existing,
          audit,
          meta: await parseStaged(staged, meta),
        });
      } catch (error) {
        reportFailure(name, error);
      }
    }
    for (const { staged, audit } of prepared) await recheckAuditedTree(staged, audit);
    for (const { dest, name, staged, meta, existing, audit } of prepared) {
      let backup: string | undefined;
      try {
        let backupPath: string | undefined;
        if (existing) {
          const backupRoot = options.backupDir ?? path.join(path.dirname(destRoot), "backups");
          backupPath = path.join(backupRoot, `ingest-${randomUUID()}`, name);
          await mkdir(path.dirname(backupPath), { recursive: true });
        }
        const current = await existingTarget(dest);
        if (
          (existing || current) &&
          (!existing ||
            !current ||
            current.isSymbolicLink() ||
            current.dev !== existing.dev ||
            current.ino !== existing.ino)
        )
          throw new Error("canonical 目标在物化期间变化，请重新执行");
        if (backupPath) {
          await rename(dest, backupPath);
          backup = backupPath;
        }
        try {
          await recheckAuditedTree(staged, audit);
          await rename(staged, dest);
        } catch (error) {
          if (backup) await rename(backup, dest);
          throw error;
        }
        result.skills.push({ ...meta, path: dest });
        result.copied.push(name);
        if (backup) result.backups.push({ name, path: backup });
      } catch (error) {
        reportFailure(name, error);
      }
    }
  } finally {
    for (const stage of stages) await rm(stage, { recursive: true, force: true });
  }
  result.skills.sort((a, b) => a.name.localeCompare(b.name));
  return result;
}

/** 校验 path 落在 canonical 下，防止路径穿越 */
export function assertSkillInsideCanonical(skillPath: string, canonicalDir: string): void {
  const absSkill = resolveAbsolutePath(skillPath);
  const absCanon = resolveAbsolutePath(canonicalDir);
  const rel = path.relative(absCanon, absSkill);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new SkillHubError({
      code: "E_PATH",
      message: `skill 路径不在 canonical 内: ${absSkill}`,
      details: { skillPath: absSkill, canonicalDir: absCanon },
    });
  }
}
