import {
  archiveCatalogSkills,
  loadHubConfig,
  resolveHubConfigPaths,
  unarchiveCatalogSkills,
} from "@skill-hub/core";
import { getDefaultHubHome, hubLayout, SkillHubError } from "@skill-hub/shared";
import { printJson, printLines } from "../output.js";
import { runIndex } from "./index-cmd.js";

export async function runArchive(options: {
  action: "archive" | "unarchive";
  names: string[];
  apply: boolean;
  yes: boolean;
  planToken?: string;
  configPath?: string;
  json: boolean;
}) {
  if (options.apply !== options.yes) {
    throw new SkillHubError({ code: "E_CONFIG", message: "写入需要同时指定 --apply --yes" });
  }
  const layout = hubLayout(getDefaultHubHome());
  const config = resolveHubConfigPaths(await loadHubConfig(options.configPath));
  const action = options.action === "archive" ? archiveCatalogSkills : unarchiveCatalogSkills;
  const result = await action({
    names: options.names,
    catalogPath: layout.catalog,
    historyPath: layout.history,
    dryRun: !options.apply,
    planToken: options.planToken,
  });
  if (options.apply) {
    try {
      await runIndex({
        json: true,
        rebuild: false,
        quiet: true,
        configPath: options.configPath,
        indexDir: config.index_dir,
      });
    } catch (cause) {
      throw new SkillHubError({
        code: "E_INDEX",
        message: "归档 catalog/history 已处理，但 BM25 刷新失败；请重新预览并确认以重试刷新",
        details: { action: options.action, changed: result.changed },
        cause,
      });
    }
  }
  if (options.json) printJson({ ...result, indexUpdated: options.apply });
  else
    printLines([
      result.action + (result.dryRun ? " (dry-run)" : " 完成"),
      ...result.items.map(({ name, before, after }) => "  " + name + ": " + before + " → " + after),
      ...(result.dryRun
        ? ["planToken: " + result.planToken, "核对后使用 --apply --yes --plan-token <token>"]
        : ["已刷新检索索引；Skill 目录、文件和现有投影均保留"]),
    ]);
  return 0;
}
