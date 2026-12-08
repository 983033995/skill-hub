import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { SkillHubError } from "@skill-hub/shared";

/** Owner-selected offline metadata, never inferred from usage or written into the catalog. */
export async function loadLocalKeywords(file: string): Promise<Map<string, string[]>> {
  try {
    if (!path.isAbsolute(file)) throw new Error("须使用绝对路径");
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let raw: string;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("须为不超过 64 KiB 的普通文件");
      const bytes = Buffer.alloc(stat.size + 1);
      let n = 0;
      while (n < bytes.length) {
        const { bytesRead } = await handle.read(bytes, n, bytes.length - n, n);
        if (!bytesRead) break;
        n += bytesRead;
      }
      if (n !== stat.size) throw new Error("读取时大小发生变化");
      raw = bytes.toString("utf8", 0, n);
    } finally {
      await handle.close();
    }
    // Do not include JSON parser excerpts (potentially private terms) in errors.
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error("无效 JSON");
    }
    if (!data || Array.isArray(data) || typeof data !== "object") throw new Error("根须为名称映射");
    const map = new Map<string, string[]>();
    for (const [name, terms] of Object.entries(data)) {
      if (
        !name.trim() ||
        !Array.isArray(terms) ||
        terms.some((t) => typeof t !== "string" || !t.trim())
      )
        throw new Error("每项须为技能名及非空字符串数组");
      if (terms.length) map.set(name, [...new Set(terms.map((t: string) => t.trim()))]);
    }
    return map;
  } catch (cause) {
    throw new SkillHubError({
      code: "E_CONFIG",
      message: `无法加载 SKILL_HUB_BM25_KEYWORDS：${cause instanceof Error ? cause.message : "读取失败"}`,
      cause,
    });
  }
}
