# ADR 0017 — MCP Skills 扩展的 SDK 与 stdio 接线

| 字段     | 值                                     |
| -------- | -------------------------------------- |
| 状态     | Accepted（选型与接线；生产迁移待验收） |
| 版本     | M3 / v0.4.0 · WP3.0                    |
| 最后更新 | 2026-12-11                             |
| Owner    | Skill Hub 维护者                       |

## 决策

**选择方案 A：用一个 v2 `serveStdio(factory)` 入口兼容两个协议时代。** 固定 `@modelcontextprotocol/server@2.5.0` 和 `@modelcontextprotocol/core@2.5.0`。保留 `skill-hub-mcp`、`SKILL_HUB_MCP_MODE` 及旧工具契约；仅当配置显式启用且工厂收到 `era === "modern"` 时挂载 Skills 扩展。默认关闭，不新增 HTTP、单独的现代 bin 或宿主必配参数。

方案 C 保留现有 v1 生产入口并延期 WP3.1。实测四个协议日期、Node 20 和只装 v2 服务端依赖的入口均可运行，因此不选 C。若真正的 Hub 迁移未通过本文的发布门禁，暂缓发布该迁移，保留上一版生产入口。并行维护两套生产入口会重复工具注册、配置和发行验收，不采用。

## stdio 实测

在 macOS arm64，用 Node 20.20.0 和 22.24.0 分别运行 [Spike](../../scripts/spike-mcp-sdk-v2.mjs)。三个 v2 包固定 2.5.0，v1 固定 1.32.1；所有服务由子进程的真实 stdin/stdout 管道驱动。fixture 对齐当前 11/3 工具名、低层 JSON Schema 和代表性结果形状，使用合成 Skill、附件与错误；它没有替换或调用 Hub 的生产处理器。

| 请求日期   | 握手及线上语义                                                                             | `full` / `runtime` | 扩展关   | 强制挂载 | 仅现代挂载 |
| ---------- | ------------------------------------------------------------------------------------------ | ------------------ | -------- | -------- | ---------- |
| 2024-11-05 | `initialize` 回显原日期；`server/discover` → `-32601`                                      | 11 / 3，通过       | `-32601` | 可用     | `-32601`   |
| 2025-06-18 | `initialize` 回显原日期；`server/discover` → `-32601`                                      | 11 / 3，通过       | `-32601` | 可用     | `-32601`   |
| 2025-11-25 | `initialize` 回显原日期；`server/discover` → `-32601`                                      | 11 / 3，通过       | `-32601` | 可用     | `-32601`   |
| 2026-07-28 | 带 `params._meta` 的 `server/discover` 返回该日期；现代连接拒绝旧 `initialize`（`-32022`） | 11 / 3，通过       | `-32601` | 可用     | 可用       |

- `@modelcontextprotocol/core/internal` 实际导出的 `SUPPORTED_PROTOCOL_VERSIONS` 顺序为 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`、`2024-10-07`。其中 `2025-03-26`、`2024-10-07` 仅核对常量，未列入矩阵。现代日期由 `server/discover.supportedVersions` 验证；生产代码不导入 `/internal` 或拼日期表。
- 每个日期 × 两种工具模式 × 三种挂载策略共 24 格，另有 2 格 v1 服务端对照。逐格断言 `tools/list` 完整 fixture 定义、说明、`tools/call` 成功、错误参数和隐藏/未知工具拒绝。旧响应保持 `content` / `isError`；现代工具响应另有 `resultType: "complete"` 与 `result._meta["io.modelcontextprotocol/serverInfo"]`。现代请求缺损 envelope 返回 `-32602`，未知现代日期返回 `-32022`；报错后仍可合法协商或调用。只探测、尚未固定时代时可回到旧握手，未知的旧日期回落到 `2025-11-25`。
- 扩展开启时宣告 `capabilities.extensions["io.modelcontextprotocol/skills"].directoryRead` 与 `resources`；`skills/list`、`resources/list` 只见精选项，`skills/get`、`resources/read`、`resources/directory/read` 能精确读取未列出的条目和目录，二进制附件以 base64 回传。关闭时上述五个方法均返回 `-32601`。**SDK 不会自动按时代隔离扩展。** 三个旧日期在强制挂载格同样可调用这五个方法，因此必须在注册前按 `era` 分支。
- 每个原始线协议子进程逐行断言 stdout 只有与请求 ID 对应的 JSON-RPC 消息、无诊断杂讯，诊断在 stderr，stdin EOF 后退出码为 0。现代版请求 envelope 包含 `io.modelcontextprotocol/protocolVersion`、`io.modelcontextprotocol/clientInfo` 和 `io.modelcontextprotocol/clientCapabilities`。
- 两种模式共 14 个 SDK client 格：v1 client → v2 服务端走旧握手；v2 client 的默认和 `auto` → v1 服务端均走旧握手，固定现代版本则拒绝；v2 client → v2 服务端默认走旧握手，`auto` / 固定现代版本走现代握手。现代格使用 v2 `SkillsClient` 验证只列精选项、精确获取、正文和附件摘要核验、目录读取，以及默认 `ttlMs: 0` / `cacheScope: "private"`。另外两格用现有 v1 client 和 v1 `InMemoryTransport` 连到 v2 的低层 `Server`。

## Wave 2 接线契约

- [服务层](../../apps/mcp-server/src/server.ts)新增内部工厂 `buildSkillHubMcpServer(options: { mode?: "full" | "runtime"; skillsExtension?: SkillsExtension } = {}): Promise<McpServer>`。构造 `McpServer` 时只传现有身份和说明；在 `mcp.server` 上显式调用 `registerCapabilities({ tools: {} })`、`setRequestHandler("tools/list", ...)`、`setRequestHandler("tools/call", ...)`，复用现有工具定义、参数校验及错误封装。不要把 `capabilities.tools` 交给 `McpServer` 构造器：实测它会宣告旧入口没有的 `listChanged: true`。需要扩展时，在连接前一次调用 `skillsExtension.attach(mcp)`。无需用 `registerTool` 重写现有 schema。
- [stdio 入口](../../apps/mcp-server/src/index.ts)调用 `serveStdio(async ({ era }) => buildSkillHubMcpServer({ mode, skillsExtension: era === "modern" && config.mcp_skills?.enabled === true ? await createHubSkillsExtension(config) : undefined }))`。监听前按现有默认值和环境变量解析并验证 `mode`，保留非法值在启动时报告 `E_CONFIG`；传入 `onerror` 并只在 stderr 诊断。扩展模块提供 `createHubSkillsExtension(config: HubConfig): Promise<SkillsExtension>`，将 Hub 的 `SkillSource` 交给 `new SkillsExtension({ source })`；它不负责监听 stdio、查看环境变量、选择协议或注册旧工具。配置由现有 loader/parser 处理；`mcp_skills.enabled` 缺省为 `false`。工厂在确认启用的现代分支才构建扩展。现代探测可以被放弃并重新构造旧时代实例，构造过程不得写用户目录或启用后台操作。
- `SkillSource.list({ cursor }, ctx)` 和可选 `listResources(ctx)` 使用精选元数据；`get(uri, ctx)`、`read(uri, ctx)`、`readDirectory(uri, { cursor }, ctx)` 走同一份完整发布资格。归档、失效、越界、不合规或超 **512 个文件 / 16 MiB** 的条目均不发布或精确读取；Hub 在目录遍历中额外限制总条目数。SDK 的非严格 catalog 只警告部分超限情况，不能替代 Hub 门禁。独立读取原始字节，长度与摘要取自同一字节序列；无损 UTF-8 用 `text`，二进制用 SDK 的 `{ bytes: Uint8Array, mimeType? }`。不要复用会分页、记录 usage 且保留归档读取的旧 `skillRead`。
- 保留 [公开工厂](../architecture/API.md#3-mcp-接口stdio) `createSkillHubMcpServer({ mode? })` 的名字、异步调用、默认模式、`E_CONFIG`、连接/关闭语义与 `SKILL_HUB_MCP_NO_START`。它返回无扩展的 v2 `mcp.server`，不返回高层 `McpServer` 或 `serveStdio` 的关闭句柄。fixture 已用旧 in-memory transport 验证低层对象的 JS 调用兼容；隔离 TS 探针也确认 v2 `Server.connect()` 接受 v1 `InMemoryTransport`，但 v2 `Server` 不能赋值给 v1 `Server` 类型。依赖 v1 构造器身份、具体类型或 `setRequestHandler(schema, ...)` 的库调用方需迁移。生产工厂源码与旧测试调用仍需在接入 PR 中编译验证，[命令包](../ops/NPM_DISTRIBUTION.md)不承诺公开 SDK 类。

## Node 与发行边界

- v2 server/core/client 的 `engines.node` 均为 `>=20`，v1 SDK 为 `>=18`，Hub 已要求 `>=20`。Spike 两个 Node 版本均用 `npm install --engine-strict --ignore-scripts` 在空临时 prefix 安装，另从只装 v2 server/core 的 prefix 实跑旧、现代协议各两个模式；该 prefix 无任何 MCP 客户端 SDK。此结果不替代真实 Hub tarball 或 Linux/桌面宿主验收。
- 服务端清单直接声明 2.5.0 的 server/core；`@opentelemetry/api` 与 `zod@^4.2.0` 由 SDK 解析。生产导入使用公开子路径（例如 `@modelcontextprotocol/server/stdio`、`@modelcontextprotocol/server/ext/skills`、`@modelcontextprotocol/core/ext/skills`）。如果将来生产代码直接导入 Zod，相应 workspace 须显式声明它；不能依赖 npm 恰好提升传递依赖。
- [pack-npm.mjs](../../scripts/pack-npm.mjs)汇总生产 workspace 的 `dependencies`，跳过 workspace 引用；`relocateImports` 把受支持的 `@skill-hub/*` 重定位到 `#skill-hub/*`，第三方 scoped 子路径按包根校验依赖，字面量动态导入受支持。v2 子路径无需新增重写规则。检查未声明依赖、同名不一致版本和编译后的 import/ESM 解析。保留 npm 文件白名单，Spike 本身不进入发行包。
- [accept-npm.mjs](../../scripts/accept-npm.mjs)的 staging manifest 直依赖白名单由 `["@modelcontextprotocol/sdk", "yaml"]` 换成 `["@modelcontextprotocol/core", "@modelcontextprotocol/server", "yaml"]`。v1 client 移到根 workspace `devDependencies` 并固定 1.32.1；验收尾端继续用它连接独立安装的 bin。新协议的 v2 client 仍由 Spike 临时安装；接入测试若直接导入它，只能放根 workspace 的开发依赖。

| 独立安装                                 | npm 解析包数 | `node_modules` 普通文件总字节 |
| ---------------------------------------- | -----------: | ----------------------------: |
| v1 SDK 1.32.1                            |           95 |                    17,502,216 |
| v2 server/core 2.5.0                     |            4 |                    15,827,575 |
| Spike 混装（v1 + v2 server/core/client） |           99 |                    34,697,505 |

两个 Node 版本的测量一致（解析出 Zod 4.6.7）。v2 生产依赖树少 91 个包，普通文件字节少 1,674,641（约 9.6%）。统计排除 symlink 和 npm 内部 lock；未计算缓存、压缩 tarball、启动时间或内存。传递依赖根据 npm 当次解析，脚本报告实际版本。混装体积属于测试开销。

| 现有 v1 client 入口                                                                                                                                                                                                                                            | 接入工作                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [accept-npm.mjs](../../scripts/accept-npm.mjs)                                                                                                                                                                                                                 | 替换 `apps/mcp-server/node_modules/.../dist/esm` 路径为开发依赖的公开导出；对真实 tarball 保留 v1 stdio 分页及错误断言，加入现代开启/关闭验证。 |
| [accept-runtime.mjs](../../scripts/accept-runtime.mjs)、[benchmark-mcp.mjs](../../scripts/benchmark-mcp.mjs)                                                                                                                                                   | 改为从根开发依赖解析公开 client/stdio；前者由 `pnpm smoke` 调用。benchmark 仍比较 v1 客户端所见两种模式的介绍与工具大小。                       |
| [audit-surface](../../tests/integration/audit-surface.test.ts)、[runtime-surface](../../tests/integration/runtime-surface.test.ts)、[usage-context](../../tests/integration/usage-context.test.ts)、[jev-surface](../../tests/integration/jev-surface.test.ts) | 改用开发依赖的 client/InMemoryTransport 公开导出。保持 v1 客户端回归，查验低层返回类型和实际 transport 类型关系。                               |

## 验收与回退

1. 用 Node 20 / 22 各运行 `node scripts/spike-mcp-sdk-v2.mjs`。脚本从公开 registry 安装精确 SDK 版本，临时包、缓存、fixture 和 home 均在 `os.tmpdir()` 的独占前缀，退出后清除；只打印 JSON 实测报告。运行 `pnpm docs:check` 检查文档链接。
2. 接入 PR 必须用干净依赖目录构建并通过 typecheck 与现有集成测试；真实 Hub 工具比较三个旧协议日期的工具名、完整 schema、说明、返回体、分页及错误，并验现代协议增加的 envelope 行为和扩展开关。保留库工厂与 CLI 入口的分别验证。
3. 在 Node 20/22 从空目录安装 `pnpm check:npm` 所产出的实际 tarball，确认无 dev client、workspace 残留或 HTTP bin；对已安装 bin 重跑旧/现代协议和两种工具模式，保留 stdout/EOF 断言。`pnpm smoke` 和 `pnpm benchmark:mcp` 仍须通过。Spike 不含真实桌面宿主、真实 Hub 发布资格、冷构建后的候选 tarball 或 npm 发布回执；这些证据分别验收。任一兼容门禁未通过，保留上一版并推迟扩展上线。
