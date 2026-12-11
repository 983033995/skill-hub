import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { SkillsExtension, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { createMcpSkillSource, InvalidMcpSkillsCursor } from "@skill-hub/router";
import type { HubConfig } from "@skill-hub/shared";

async function withProtocolCursor<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof InvalidMcpSkillsCursor)
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
    throw error;
  }
}

export async function createHubSkillsExtension(config: HubConfig): Promise<SkillsExtension> {
  const hub = createMcpSkillSource(config);
  const source: SkillSource = {
    ...hub,
    list: (params) => withProtocolCursor(() => hub.list(params)),
    readDirectory: (uri, params) => withProtocolCursor(() => hub.readDirectory(uri, params)),
  };
  return new SkillsExtension({ source, cacheHint: { ttlMs: 300_000, cacheScope: "public" } });
}
