# ADR 0016 — 渐进读取与 Skill 归档状态

状态：Accepted

日期：2026-12-11

范围：M2，Hub 发现、CLI 与库的正文读取契约。

## 背景

长 Skill 首次读取常只需要目录。已归档 Skill 应从常规发现消失，但在维护者明确知道名称时仍应可读取。

## 决定

- `skillList`、默认搜索及其发现入口排除归档项；库调用 `skillList({includeArchived: true})` 可显式列出。精确名称 `skillRead` 仍可读取归档 Skill，并在返回结果附带 `warning: "archived"`；归档项不进入名称建议。此决策不删除 Skill 文件，也不扩展 `skillFetch` 或附件列表的发现范围。
- `read --outline` 提供引言、章节及 frontmatter 中 `metadata.skill-hub-core` 声明的核心小节；`read --section <slug-or-id>` 按章节内容分页。库接口导出 `parseSkillOutline` 和 `extractSkillSection`。大纲与章节只适用于 `SKILL.md`，且不能同时请求。
- `read --if-none-match <hash>` 仅适用于首段。比较完整文件 SHA-256，接受有/无前缀及大小写；命中返回 `notModified: true` 和空正文。响应始终保留规范化的摘要，章节偏移和续读偏移仍为 UTF-16。
- 完整正文仍是默认行为。仅在 `SKILL_HUB_READ_POLICY=auto-outline` 时，超过 12,000 个 UTF-16 单元的隐式 `SKILL.md` 首段读改为大纲；设定明确模式、章节、offset 或条件重验均不触发。原文件边界、大小和安全检查适用于所有读取方式。

## 验收

用同一份归档 catalog 验证默认列表、显式列表与保留警告的精确读；同时覆盖大纲、章节、顺序分页、大小写不同的重验和内容改动后的读取。usage 的采纳统计仍以成功正文首段为基础。
