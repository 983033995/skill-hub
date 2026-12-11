import path from "node:path";
import {
  loadHubConfig,
  previewExternalLock,
  resolveHubConfigPaths,
  type ExternalLockFormat,
} from "@skill-hub/core";
import { SkillHubError, hubLayout } from "@skill-hub/shared";
import { printJson, printLines } from "../output.js";

export async function runImportPreview(options: {
  from: string;
  file?: string;
  json: boolean;
  configPath?: string;
}): Promise<number> {
  let format: ExternalLockFormat;
  if (options.from === "skillshare") {
    format = "skillshare";
  } else if (options.from === "vercel-skills") {
    format =
      options.file && path.basename(options.file) === "skills-lock.json"
        ? "vercel-local"
        : "vercel-global";
  } else {
    throw new SkillHubError({
      code: "E_CONFIG",
      message: "--from 仅支持 vercel-skills 或 skillshare",
    });
  }

  const config = resolveHubConfigPaths(await loadHubConfig(options.configPath));
  const report = await previewExternalLock({
    format,
    lockPath: options.file,
    canonicalDir: config.canonical_dir,
    stateDir: hubLayout().home,
  });
  if (options.json) printJson(report);
  else {
    const { total, supported, unsupported, canonicalPresent, managedLocked } = report.summary;
    printLines([
      `外部锁预览（只读）: ${report.format} ${JSON.stringify(report.lockPath)}`,
      `共 ${total} 项，可映射 ${supported} 项，不可映射 ${unsupported} 项；canonical 已有 ${canonicalPresent} 项，已绑定 ${managedLocked} 项`,
      ...report.entries.map(
        (entry) =>
          `  ${entry.name ?? JSON.stringify(entry.key)}: ${entry.suggestedCommand ?? entry.unsupportedReason ?? (entry.managedLocked ? "已绑定" : "请人工核对")}`,
      ),
      ...report.issues.map((issue) => `  [${issue.code}] ${issue.message}`),
    ]);
  }
  return 0;
}
