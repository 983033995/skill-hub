import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import {
  inspectSourceReport,
  loadHubConfig,
  parseCatalogJson,
  resolveHubConfigPaths,
  validateReportName,
  type Catalog,
  type CatalogSkillEntry,
} from "@skill-hub/core";
import { inspectSkillRead, withUsageScope } from "@skill-hub/router";
import {
  getDefaultHubHome,
  hubLayout,
  resolveAbsolutePath,
  SkillHubError,
} from "@skill-hub/shared";
import { printJson, printLines } from "../output.js";

export function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function formatCatalogSource(entry: CatalogSkillEntry | null | undefined): string {
  if (typeof entry?.provenance?.sourceRef === "string") {
    return entry.provenance.sourceRef;
  }
  if (typeof entry?.source === "string") {
    return entry.source;
  }
  return "unknown";
}

type CatalogBigIntStats = {
  dev: bigint;
  ino: bigint;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};

type CatalogFileHandle = {
  stat(opts: { bigint: true }): Promise<CatalogBigIntStats>;
  readFile(encoding: "utf8"): Promise<string>;
  close(): Promise<void>;
};

export type CatalogFsOps = {
  lstat(filePath: string, opts: { bigint: true }): Promise<CatalogBigIntStats>;
  stat(filePath: string, opts: { bigint: true }): Promise<CatalogBigIntStats>;
  realpath(filePath: string): Promise<string>;
  open(filePath: string, flags: number): Promise<CatalogFileHandle>;
};

const defaultCatalogFsOps: CatalogFsOps = { lstat, stat, realpath, open };

export type CatalogFileInspection = {
  path: string;
  dev: bigint | null;
  ino: bigint | null;
  status: "present" | "missing" | "unknown";
  catalog: Catalog | null;
  code: string | null;
  issue: string | null;
};

async function inspectCatalogFile(
  filePath: string,
  fsOps: CatalogFsOps = defaultCatalogFsOps,
): Promise<CatalogFileInspection> {
  let info;
  try {
    info = await fsOps.lstat(filePath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        path: filePath,
        dev: null,
        ino: null,
        status: "missing",
        catalog: null,
        code: null,
        issue: null,
      };
    }
    return {
      path: filePath,
      dev: null,
      ino: null,
      status: "unknown",
      catalog: null,
      code: "E_PATH",
      issue: String(error),
    };
  }
  let expected: CatalogBigIntStats = info;
  let dev: bigint | null = null;
  let ino: bigint | null = null;
  try {
    const resolvedPath = info.isSymbolicLink() ? await fsOps.realpath(filePath) : filePath;
    if (info.isSymbolicLink()) {
      const targetInfo = await fsOps.lstat(resolvedPath, { bigint: true });
      if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
        return {
          path: filePath,
          dev: null,
          ino: null,
          status: "unknown",
          catalog: null,
          code: "E_PATH",
          issue: "catalog 必须是普通文件",
        };
      }
      expected = targetInfo;
    } else if (!info.isFile()) {
      return {
        path: filePath,
        dev: null,
        ino: null,
        status: "unknown",
        catalog: null,
        code: "E_PATH",
        issue: "catalog 必须是普通文件",
      };
    }
    const handle = await fsOps.open(
      resolvedPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let raw: string;
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) {
        return {
          path: filePath,
          dev: null,
          ino: null,
          status: "unknown",
          catalog: null,
          code: "E_PATH",
          issue: "catalog 必须是普通文件",
        };
      }
      const current = await fsOps.stat(filePath, { bigint: true }).catch(() => null);
      if (
        opened.dev !== expected.dev ||
        opened.ino !== expected.ino ||
        !current ||
        !current.isFile() ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino
      ) {
        return {
          path: filePath,
          dev: null,
          ino: null,
          status: "unknown",
          catalog: null,
          code: "E_PATH",
          issue: "catalog 在读取期间发生变化",
        };
      }
      dev = opened.dev;
      ino = opened.ino;
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
    const catalog = parseCatalogJson(raw, filePath);
    return {
      path: filePath,
      dev,
      ino,
      status: "present",
      catalog,
      code: null,
      issue: null,
    };
  } catch (error) {
    return {
      path: filePath,
      dev,
      ino,
      status: "unknown",
      catalog: null,
      code: error instanceof SkillHubError ? error.code : "E_PATH",
      issue: String(error),
    };
  }
}

async function isSameCatalogTarget(
  hasCustomCatalog: boolean,
  layoutCatalog: string,
  targetInfo: CatalogFileInspection,
  fsOps: Pick<CatalogFsOps, "lstat" | "stat"> = defaultCatalogFsOps,
): Promise<boolean> {
  if (!hasCustomCatalog) return true;
  if (targetInfo.dev === null || targetInfo.ino === null) return false;
  let defaultInfo;
  try {
    defaultInfo = await fsOps.lstat(layoutCatalog, { bigint: true });
  } catch {
    return false;
  }
  const defaultTarget = defaultInfo.isSymbolicLink()
    ? await fsOps.stat(layoutCatalog, { bigint: true }).catch(() => null)
    : defaultInfo;
  if (!defaultTarget || !defaultTarget.isFile()) return false;
  return defaultTarget.dev === targetInfo.dev && defaultTarget.ino === targetInfo.ino;
}

export async function inspectCatalogPair(
  options: { catalogPath: string; defaultCatalogPath: string; hasCustomCatalog: boolean },
  fsOps: CatalogFsOps = defaultCatalogFsOps,
): Promise<{
  targetInfo: CatalogFileInspection;
  defaultInfo: CatalogFileInspection;
  sameCatalog: boolean;
}> {
  const targetInfo = await inspectCatalogFile(options.catalogPath, fsOps);
  const sameCatalog = await isSameCatalogTarget(
    options.hasCustomCatalog,
    options.defaultCatalogPath,
    targetInfo,
    fsOps,
  );
  const defaultInfo = sameCatalog
    ? targetInfo
    : await inspectCatalogFile(options.defaultCatalogPath, fsOps);
  return { targetInfo, defaultInfo, sameCatalog };
}

export async function runSourceReport(options: {
  name: string;
  json: boolean;
  catalogPath?: string;
  configPath?: string;
}): Promise<number> {
  const { name } = options;
  validateReportName(name);
  const config = resolveHubConfigPaths(await loadHubConfig(options.configPath));
  const layout = hubLayout(getDefaultHubHome());
  const catalogPath = options.catalogPath
    ? resolveAbsolutePath(options.catalogPath)
    : layout.catalog;
  const { targetInfo, defaultInfo, sameCatalog } = await inspectCatalogPair({
    catalogPath,
    defaultCatalogPath: layout.catalog,
    hasCustomCatalog: Boolean(options.catalogPath),
  });
  const defaultCatalogIssue = defaultInfo.issue;
  let entry: CatalogSkillEntry | undefined;
  let catalogStatus: "present" | "not_listed" | "missing" | "unknown" = targetInfo.status;
  const catalogIssue = targetInfo.issue;
  if (targetInfo.status === "present" && targetInfo.catalog) {
    entry = Object.values(targetInfo.catalog.skills).find((item) => item.name === name);
    catalogStatus = entry ? "present" : "not_listed";
  }

  // Exercise runtime's real read guards without writing usage or returning any Skill text.
  const runtime = await withUsageScope(
    "cli",
    async () => {
      if (catalogStatus === "missing") {
        // With no catalog, runtime discovery walks the entire store (including sibling links).
        // A targeted diagnostic cannot establish which same-name directory that scan would pick.
        return {
          readable: null,
          path: null,
          actual: null,
          hash: null,
          code: "E_INDEX",
          issue: "catalog 缺失；未执行全库扫描回退，runtime 路径和可读性未知",
        };
      }
      if (catalogStatus === "unknown" || !targetInfo.catalog) {
        return {
          readable: false,
          path: null,
          actual: null,
          hash: null,
          code: targetInfo.code ?? "E_PARSE",
          issue: catalogIssue,
        };
      }
      try {
        const read = await inspectSkillRead({
          name,
          configPath: options.configPath,
          catalogPath,
          catalog: targetInfo.catalog,
          maxChars: 1,
        });
        return {
          readable: true,
          path: read.path,
          actual: read.actualPath,
          hash: read.hash,
          code: null,
          issue: null,
        };
      } catch (error) {
        return {
          readable: false,
          path: entry?.path ?? null,
          actual: null,
          hash: null,
          code: error instanceof SkillHubError ? error.code : "E_PATH",
          issue: String(error),
        };
      }
    },
    false,
  );

  const { copies, managed } = await inspectSourceReport({
    name,
    config,
    stateDir: layout.home,
    recordedPath: runtime.path ?? undefined,
  });

  const configPath = options.configPath ? resolveAbsolutePath(options.configPath) : undefined;
  const configFlag = configPath ? ` --config ${quoteShellArg(configPath)}` : "";
  const catalogFlag = options.catalogPath ? ` --catalog ${quoteShellArg(catalogPath)}` : "";

  const nextSteps: string[] = [];
  if (!runtime.readable) {
    nextSteps.push(
      `核对 catalog 记录路径及 SKILL.md；用 read ${name}${configFlag}${catalogFlag} --max-chars 1 复查。`,
    );
  }
  if (copies.conflictBasis === "SKILL.md")
    nextSteps.push("按列出的路径核对 SKILL.md 与基准不同的版本，再选择要保留的副本。");
  else if (copies.conflictBasis === "tree")
    nextSteps.push("人工比较列出的不同目录树，保留独立副本；不要自动覆盖。");
  if (copies.items.some((i) => ["wrong_target", "broken_link"].includes(i.status)))
    nextSteps.push("核对错指或失效链接的实际目标。");
  if (
    copies.items.some(
      (i) =>
        i.status === "external_link" || (i.role === "recorded" && !i.treeHash && i.manifestHash),
    )
  )
    nextSteps.push(
      "外部或单列的记录路径仅检查 SKILL.md。摘要相同不能证明附件一致；需要判断整树时，手动核对相应目标的附件。",
    );
  if (copies.items.some((i) => i.status === "external_link" && !i.manifestHash))
    nextSteps.push("按对应路径的诊断检查清单的名称、大小和文件类型，再重跑报告。");
  if (copies.items.some((i) => i.status === "blocked"))
    nextSteps.push("核对被阻止的路径、文件类型或访问权限后重新检查。");
  if (managed.lockStatus === "unmanaged")
    nextSteps.push("没有此技能的来源锁；确认同内容的明确来源后才可预览 adopt。");
  if (managed.lockStatus === "unknown" || !managed.lockValid)
    nextSteps.push("核对 managed lock 的格式、权限和备份。");
  if (!managed.canonicalGitSafe)
    nextSteps.push("核对 canonical 中的 .git 元数据或内部链接，不能直接更新覆盖。");
  if (managed.localStatus === "modified")
    nextSteps.push("保留并核对 canonical 本地修改，不能直接更新覆盖。");
  if (managed.localStatus === "blocked" || managed.localStatus === "missing")
    nextSteps.push("核对 canonical 路径及备份，再处理更新。");
  if (defaultCatalogIssue)
    nextSteps.push("默认 catalog 无效，会阻止 CLI update 预览；先核对或重建默认 catalog。");
  if (managed.sourceAvailability === "missing")
    nextSteps.push(
      `恢复锁定的本地路径；若已移动，可运行 migrate-source ${name}${configFlag} --source <同内容的新路径> 预览迁移。`,
    );
  else if (managed.source?.type === "github")
    nextSteps.push(
      `Git 上游未联网检查；需要时显式运行 check-updates ${name}${configFlag} 检查上游。`,
    );
  else if (managed.source && managed.upstreamStatus === "unknown")
    nextSteps.push("核对锁定的本地来源能否安全读取、名称是否仍匹配。");
  else if (managed.updateAvailable === true && !managed.applyBlocked && !defaultCatalogIssue)
    nextSteps.push(`可运行 update ${name}${configFlag} 预览文件差异。`);
  if (!nextSteps.length) nextSteps.push("已检查的路径无需处理。");

  const report = {
    name,
    readOnly: true,
    catalog: {
      path: catalogPath,
      status: catalogStatus,
      recordedPath: entry?.path ?? null,
      source: entry?.source ?? null,
      provenance: entry?.provenance ?? null,
      issue: catalogIssue,
      defaultPath: layout.catalog,
      defaultStatus: defaultInfo.status === "unknown" ? "invalid" : defaultInfo.status,
      defaultIssue: defaultCatalogIssue,
    },
    runtime,
    copies,
    managed,
    nextSteps,
  };
  const reference = copies.items.find((i) => i.manifestHash);
  if (options.json) printJson(report);
  else
    printLines([
      `source-report ${name}（只读，不联网）`,
      `  catalog: ${catalogStatus}  ${entry?.path ?? catalogPath}${catalogIssue ? "  " + catalogIssue : ""}`,
      ...(defaultCatalogIssue && !sameCatalog
        ? [`  默认 catalog: invalid  ${layout.catalog}  ${defaultCatalogIssue}`]
        : []),
      `  来源记录: ${formatCatalogSource(entry)}`,
      `  runtime: ${runtime.readable === null ? "unknown" : runtime.readable ? "readable" : "unreadable"}  ${runtime.actual ?? runtime.path ?? "unknown"}${runtime.issue ? "  " + runtime.issue : ""}`,
      `  同名副本冲突=${copies.conflict ?? "unknown"}${copies.conflictBasis === "SKILL.md" ? "（SKILL.md 文件内容不同）" : copies.conflictBasis === "tree" ? "（完整目录树不同）" : ""}`,
      ...(reference
        ? [`  SKILL.md 比较基准：${reference.role}:${reference.id}  ${reference.path}`]
        : []),
      ...copies.items.map(
        (i) =>
          `    ${i.role}:${i.id} ${i.status}  ${i.path}${i.actual ? " → " + i.actual : ""}${i.manifestHash ? (i === reference ? "  基准" : i.manifestHash === reference?.manifestHash ? "  SKILL.md 与基准相同" : "  SKILL.md 与基准不同") : ""}${i.treeHash ? "  tree=" + i.treeHash : ""}${i.issue ? "  " + i.issue : ""}`,
      ),
      `  managed lock: ${managed.lockStatus}  ${managed.lockPath}`,
      ...(managed.source
        ? [
            `  锁定来源: ${managed.source.path ?? managed.source.url} (subpath=${managed.source.subpath}${managed.source.ref ? ", ref=" + managed.source.ref : ""})`,
          ]
        : []),
      `  canonical相对锁基线: ${managed.localStatus}；来源路径: ${managed.sourceAvailability}；上游内容: ${managed.upstreamStatus}`,
      `  managed更新阻止覆盖: ${managed.applyBlocked}（此报告不授权写入）`,
      ...managed.issues.map((issue) => `  issue: ${issue}`),
      ...nextSteps.map((step) => `  下一步: ${step}`),
    ]);
  if (
    catalogIssue ||
    defaultCatalogIssue ||
    managed.issues.length ||
    copies.items.some((i) => i.status === "blocked" || i.status === "broken_link")
  )
    return 3;
  return runtime.readable ? 0 : runtime.code === "E_NOT_FOUND" ? 1 : 3;
}
