#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadHubConfig } from "@skill-hub/core";
import { SKILL_HUB_VERSION, SkillHubError } from "@skill-hub/shared";
import { buildSkillHubMcpServer, resolveMcpMode } from "./server.js";
import { createHubSkillsExtension } from "./skills-extension.js";
export { createSkillHubMcpServer } from "./server.js";

export async function main(): Promise<void> {
  const mode = resolveMcpMode();
  const skills = process.env.SKILL_HUB_MCP_SKILLS;
  if (skills !== undefined && skills !== "on" && skills !== "off") {
    throw new SkillHubError({
      code: "E_CONFIG",
      message: "SKILL_HUB_MCP_SKILLS 必须为 on 或 off",
    });
  }
  // 诊断：只写 stderr，避免污染 MCP stdio JSON-RPC
  console.error(`[skill-hub-mcp] starting v${SKILL_HUB_VERSION} pid=${process.pid}`);
  serveStdio(
    async ({ era }) => {
      if (era === "modern" && skills !== "off") {
        const config = await loadHubConfig();
        if (skills === "on" || config.mcp_skills?.enabled === true)
          return buildSkillHubMcpServer({
            mode,
            skillsExtension: await createHubSkillsExtension(config),
          });
      }
      return buildSkillHubMcpServer({ mode });
    },
    { onerror: (error) => reportError(error) },
  );
}

function reportError(error: unknown): void {
  const message =
    error instanceof SkillHubError
      ? error.toDisplayString()
      : error instanceof Error
        ? error.message
        : error;
  console.error("[skill-hub-mcp]", message);
}

/** 库侧探测（非 MCP 进程）。 */
export function mcpServerPlaceholder(): string {
  return `skill-hub mcp-server ${SKILL_HUB_VERSION}`;
}

/**
 * 默认作为 stdio MCP 入口启动。
 * - 宿主（WorkBuddy/Cursor）通过 `node …/index.js` 拉起时必须进入 main
 * - 仅当被库 import 且设置 SKILL_HUB_MCP_NO_START=1 时跳过
 * - 旧逻辑用 path.endsWith 判断，路径被 wrapper 改写时会静默不启动 → Connection closed
 */
function shouldAutoStart(): boolean {
  if (process.env.SKILL_HUB_MCP_NO_START === "1") return false;
  if (process.env.SKILL_HUB_MCP_FORCE_START === "1") return true;
  // 作为 CLI / MCP 入口：有 argv[1] 且不是 -e / 交互 REPL
  const entry = process.argv[1];
  if (!entry) return false;
  if (entry === "-" || entry === "--") return false;
  return true;
}

if (shouldAutoStart()) {
  main().catch((err) => {
    reportError(err);
    process.exit(1);
  });
}
