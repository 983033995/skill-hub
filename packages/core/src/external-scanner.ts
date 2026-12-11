import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { SkillHubError } from "@skill-hub/shared";
import type { SkillAuditFinding } from "./audit.js";
import { copySkillTree } from "./managed/canonical.js";
import { hashSkillTree, inspectSkillTree } from "./tree.js";

// Explicit single-skill discovery and JSON shape reviewed for this standalone version.
const SUPPORTED_VERSION = "0.7.4";
const BINARY = "snyk-agent-scan";
const SNAPSHOT = "skill-hub-target";
const exec = promisify(execFile);

export type ExternalScannerExecutor = (
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number },
) => Promise<string>;

export interface ExternalScannerResult {
  complete: boolean;
  findings: SkillAuditFinding[];
}

export interface ExternalScanner {
  version: string;
  scan(root: string, treeHash: string): Promise<ExternalScannerResult>;
}

const execute: ExternalScannerExecutor = async (executable, args, options) => {
  const { stdout } = await exec(executable, args, {
    ...options,
    encoding: "utf8",
    shell: false,
    killSignal: "SIGKILL",
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
};

async function findExecutable(searchPath: string | undefined): Promise<string | undefined> {
  for (const dir of (searchPath ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, BINARY);
    try {
      await access(candidate, constants.X_OK);
      const binary = await realpath(candidate);
      if ((await stat(binary)).isFile()) return binary;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
    }
  }
  return undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function incomplete(reason: string): ExternalScannerResult {
  return {
    complete: false,
    findings: [
      {
        ruleId: "agent-scan-incomplete",
        severity: "warning",
        message: reason,
        file: ".",
        line: 1,
        excerpt: "[内容省略]",
      },
    ],
  };
}

function parseReport(
  stdout: string,
  cwd: string,
  manifest: string,
  expected: Set<string>,
): ExternalScannerResult {
  const paths = object(JSON.parse(stdout))?.scan_path_responses;
  if (!Array.isArray(paths) || paths.length !== 1) throw new Error("Unexpected scan scope");
  const result = object(paths[0]);
  const skills = result?.skill_risks;
  if (
    result?.path !== cwd ||
    result.error != null ||
    !Array.isArray(result.server_risks) ||
    result.server_risks.length !== 0 ||
    !Array.isArray(skills) ||
    skills.length !== 1
  )
    throw new Error("Missing target or unexpected scan scope");

  const skill = object(skills[0]);
  const files = skill?.files;
  const risks = object(skill?.risk_indexes);
  if (
    typeof skill?.name !== "string" ||
    !skill.name.trim() ||
    skill.error != null ||
    !risks ||
    !Array.isArray(files) ||
    files.length !== expected.size ||
    !files.some((file) => object(file)?.name === manifest && object(file)?.type === "instruction")
  )
    throw new Error("Missing target skill results");
  for (const file of files) {
    const name = object(file)?.name;
    const type = object(file)?.type;
    if (
      typeof name !== "string" ||
      !expected.delete(name) ||
      (type !== "instruction" && type !== "script" && type !== "asset")
    )
      throw new Error("Incomplete target inventory");
  }

  const findings: SkillAuditFinding[] = [];
  for (const [id, value] of Object.entries(risks)) {
    const score = object(value)?.score;
    if (
      !/^[a-z][a-z0-9_]{0,79}$/.test(id) ||
      typeof score !== "number" ||
      !Number.isInteger(score) ||
      score < 0 ||
      score > 1000
    ) {
      throw new Error("Unknown scan result schema");
    }
    if (score > 0) {
      findings.push({
        ruleId: `agent-scan:${id}`,
        severity: score === 1000 ? "critical" : "high",
        message: "外置扫描器报告 Skill 风险",
        file: ".",
        line: 1,
        excerpt: "[内容省略]",
      });
    }
  }
  return { complete: true, findings };
}

/** Load the external scanner only with explicit upload consent. No installer or shell is used. */
export function loadExternalScanner(
  env: NodeJS.ProcessEnv = process.env,
  run: ExternalScannerExecutor = execute,
): ExternalScanner | undefined {
  const selection = env.SKILL_HUB_EXTERNAL_SCANNER?.trim();
  if (!selection || selection === "off") return undefined;
  if (selection !== "agent-scan") {
    throw new SkillHubError({
      code: "E_CONFIG",
      message: "SKILL_HUB_EXTERNAL_SCANNER 仅支持 off 或 agent-scan",
    });
  }
  if (env.SKILL_HUB_EXTERNAL_SCANNER_ALLOW_UPLOAD !== "1") {
    throw new SkillHubError({
      code: "E_CONFIG",
      message: "启用 agent-scan 需设置 SKILL_HUB_EXTERNAL_SCANNER_ALLOW_UPLOAD=1，明确允许上传快照",
    });
  }
  const searchPath = env.PATH;
  const token = env.SNYK_TOKEN;
  return {
    version: `snyk-agent-scan@${SUPPORTED_VERSION}`,
    async scan(root, treeHash) {
      let scratch: string | undefined;
      try {
        const binary = await findExecutable(searchPath);
        if (!binary) return incomplete("PATH 中没有可执行的 snyk-agent-scan");
        if ((await hashSkillTree(root)) !== treeHash)
          return incomplete("外置扫描源与预期树哈希不一致");
        scratch = await mkdtemp(path.join(await realpath(tmpdir()), "skill-hub-ext-audit-"));
        const home = path.join(scratch, "home");
        await mkdir(home, { mode: 0o700 });
        const launch = {
          cwd: scratch,
          env: {
            HOME: home,
            USERPROFILE: home,
            XDG_CONFIG_HOME: home,
            XDG_CACHE_HOME: home,
            XDG_DATA_HOME: home,
            XDG_STATE_HOME: home,
            TMPDIR: home,
            LOGNAME: "skill-hub",
            USER: "skill-hub",
            PATH: (searchPath ?? "")
              .split(path.delimiter)
              .filter((dir) => path.isAbsolute(dir))
              .join(path.delimiter),
            ...(token ? { SNYK_TOKEN: token } : {}),
          },
          timeout: 5_000,
        };
        if ((await run(binary, ["--version"], launch)).trim() !== SUPPORTED_VERSION)
          return incomplete("不支持当前 snyk-agent-scan 版本");

        const snapshot = path.join(scratch, SNAPSHOT);
        await copySkillTree(root, snapshot);
        const inventory = await inspectSkillTree(snapshot);
        if (inventory.treeHash !== treeHash) return incomplete("外置扫描快照与预期树哈希不一致");
        const manifest = (await stat(path.join(snapshot, "SKILL.md")).catch(() => null))?.isFile()
          ? "SKILL.md"
          : "skill.md";
        const target = path.join(snapshot, manifest);
        if (!(await stat(target)).isFile()) return incomplete("外置扫描快照缺少 Skill 清单");
        const config = path.join(scratch, "config.yaml");
        await writeFile(config, "{}\n", { mode: 0o600 });
        const stdout = await run(
          binary,
          [
            "scan",
            "--json",
            "--show-analysis-results",
            "--config-file",
            config,
            "--storage-file",
            path.join(scratch, "scan-state.json"),
            target,
          ],
          { ...launch, timeout: 60_000 },
        );
        if ((await hashSkillTree(snapshot)) !== treeHash)
          return incomplete("外置扫描期间快照发生变化");
        return parseReport(
          stdout,
          scratch,
          manifest,
          new Set(
            inventory.entries.filter((entry) => entry.kind === "file").map((entry) => entry.path),
          ),
        );
      } catch {
        // No raw stdout, stderr, upstream evidence, exception text or absolute paths escape.
        return incomplete("外置扫描执行失败或未返回完整的目标结果");
      } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true });
      }
    },
  };
}
