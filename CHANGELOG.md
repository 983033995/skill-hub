# Changelog

## [0.4.0] - 2026-12-11

### M3 — MCP Skills Extension, Pre-Install Audit Gate & Source Compatibility

- **WP3.0 — MCP SDK v2 Strategy (ADR 0017)**: Add reproducible `scripts/spike-mcp-sdk-v2.mjs` verifying protocol negotiation across `2024-11-05`, `2025-06-18`, `2025-11-25`, and `2026-07-28`, and adopt a single v2 `serveStdio(factory)` entry while preserving legacy tool contracts and `createSkillHubMcpServer({ mode? })`.
- **WP3.1 — `io.modelcontextprotocol/skills` Extension**: Migrate `@skill-hub/mcp-server` to `@modelcontextprotocol/server@2.5.0` and `@modelcontextprotocol/core@2.5.0`; add opt-in `SKILL_HUB_MCP_SKILLS=on|off` (default off, modern era only) and `mcp_skills` config (`enabled`, `include`, `max_list`) exposing curated `skills/list` metadata alongside full eligible canonical access for `skills/get`, `resources/read`, and `resources/directory/read` via a dedicated raw-byte reader (512 entries / 16 MiB per-skill caps, exact `size` and `sha256:` parity, no `archived` or traversal access).
- **WP3.2 — Pre-Install Audit Gate**: Enforce static security audit gates before `install`, `adopt`, `update`, `materializeToCanonical`, and `ingest --no-materialize`, blocking `high`/`critical` findings and incomplete scans with `E_CONFLICT` (`details.reason="audit_blocked"`, exit code `2`), upgrading `update` plan tokens to `skill-hub-update-plan-v2` bound to audit digests and `--allow-audit-risk`, recording audit overrides in `history.jsonl`, and adding an opt-in, dual-gated, fail-closed `snyk-agent-scan` adapter (`SKILL_HUB_EXTERNAL_SCANNER=agent-scan` + `SKILL_HUB_EXTERNAL_SCANNER_ALLOW_UPLOAD=1`).
- **WP3.3 — Source Syntax & External Lock Preview**: Support explicit `github:owner/repo[/subpath]` source syntax without treating missing multilevel local paths as GitHub repositories, export `previewExternalLock`, and add read-only `skill-hub import-preview --from vercel-skills|skillshare [--file <path>]` for Vercel global/project locks and Skillshare `.metadata.json` v1 with zero disk writes or network calls.

## [0.3.0] - 2026-12-11

### M2 — Progressive Outline Reads, Lint, Archive Lifecycle & Eval Capture

- Modularize `packages/core/src/managed.ts` into 11 focused submodules and `packages/router/src/hub-service.ts` into 7 submodules with zero public API change; upgrade `frontmatter.ts` to strict `yaml@2.9.1` parsing with prototype-pollution protection and controlled single-line `description` legacy fallback (`strictYaml: false`).
- Add `mode=outline`, section-scoped UTF-16 `section` paging, `metadata["skill-hub-core"]` inlining, opt-in `SKILL_HUB_READ_POLICY=auto-outline` (off by default), and case-insensitive `if_none_match` SHA-256 revalidation to `skill_read` and `skill-hub read`; isolate `outline`, `section`, and `revalidate` usage metrics from the `initialBodyReads` denominator and narrow search-to-read adoption tracking to initial body reads only.
- Add read-only `skill-hub lint` (L001–L008), read-only `skill-hub stale`, and full-pipeline `archived` Skill status across `catalog`, `conflict`, `managed`, `ingest`, `sync`, `index-cmd`, `index-store`, `runtime`, `context-cost`, and `usage-overview`, with write-locked `planToken`-confirmed `archive` / `unarchive` commands that never delete or move disk directories.
- Add `usage --adoption` UTC daily/weekly trends, opt-in isolated `SKILL_HUB_EVAL_CAPTURE` logging (ADR 0015), `eval-router.mjs --dataset`, and ADR 0016; expand read-only Web UI (`apps/web`) with `/api/lint`, `/api/stale`, `?includeArchived=1`, `adoption` summary, and top-level non-GET `405` enforcement.

### M1 — Hardening & Adoption Baseline

- Isolate per-Skill static audit failures: out-of-root symlinks and unreadable entries emit `external-link` findings with `complete=false` without opening external targets, and `skillAudit` uses `Promise.allSettled` with `summary.incomplete`.
- Add `suggestSkillNames` (`E_NOT_FOUND` `details.suggestions` + MCP error message hints) without silently substituting another Skill.
- Track bounded per-origin search-to-read `searchRank` / `searchAgeMs` in opt-in `usage.jsonl` (`version: 1`) and enforce README pinned package version parity in `scripts/check-docs.mjs`.

## 0.2.3 (2026-12-08)

- Add opt-in local BM25 keywords (`SKILL_HUB_BM25_KEYWORDS`) for task descriptions in another language without editing installed Skills or rebuilding their catalog, forward the variable in `scripts/opencode-hub.mjs`, build BM25 indexes atomically, and report actual keyword usage cleanly without leaking private terms into exportable artifacts.
- Add the offline `skill-hub source-report <name> [--catalog <path>] [--json]` CLI to compare runtime readability, agent/source copies, managed locks and root `.git` safety with single-snapshot `bigint` handle/identity verification and safely shell-quoted next-step commands.

## 0.2.2 (2026-10-29)

- Add an npm-distributed `skill-hub-opencode` launcher that uses the installed MCP/profile files and forwards explicit Hub/config/mode/usage settings. Keep HTTP MCP excluded.
- Make npm installation and one shared Skill store the primary README path, focused on discovering accumulated Skills, reviewing source updates/static risks, and avoiding per-agent version drift.

### HTTP MCP withdrawal (2026-10-29)

- Remove the HTTP MCP entry, remote adapter and HTTP distribution command from current source and future package candidates. Keep CLI, stdio full/runtime, local Web, npm packaging and OIDC release automation.
- Existing npm 0.2.0/0.2.1 artifacts and release records remain unchanged. Version0.2.2 distributes the updated local program; no hosted endpoint is deployed. Earlier release notes remain historical records.

### Review safety fixes (2026-10-29)

- Restore managed failure recovery at each rename/publication stage; preserve root Git metadata during update/rollback and reject references into replaceable Skill payloads.
- Clean only verified transaction snapshots, retaining concurrent edits and reporting cleanup failures instead of silently keeping old trees after every successful update.
- Reject manifest/evaluation output paths that alias their input catalog, dataset or active manifest configuration before any writes or paid-evaluation requests.
- Resolve explicitly selected built-in source IDs through existing Agent paths; adapt OpenCode acceptance updates to preview tokens and retain complete search observations above 100 candidates within the existing event-size limit.

## 0.2.1 (2026-10-26)

- Automate stable tag releases through GitHub Actions/npm OIDC after full CI, tag/main ancestry checks, exact package acceptance and official registry integrity/install verification.
- Bypass stale mirror metadata when accepting newly published registry packages; leave personal npm config untouched.

## 0.2.0 (2026-10-26)

### Project review and public documentation (2026-10-26)

- Refresh the bilingual README with a safe isolated quick start, real synthetic-data screenshots, MCP setup, managed-update plans and usage/context visibility.
- Audit the completion matrix and refresh operating procedures, data models, user scenarios and handoff. Keep paid evaluation, host-level acceptance and remote MCP gaps explicit; distinguish current capabilities from historical plans.
- Integrate pending work on the latest protected-main baseline without reverting its Vitest/Actions upgrades. Keep private source notes and runtime outputs out of the public delivery.


### Web usage-rate and context-budget view (2026-10-26)

- Add a read-only usage/budget page with time, origin, category, text and observation-state filters; sort by usage rate, last read, body token estimate or name before pagination.
- Keep the rate denominator fixed across UI filters within the selected time/origin/current catalog. Distinguish unobserved data, missing samples, partial logs and unavailable budgets; default to MCP rather than mixing Web browsing. No usage recording is enabled automatically.

### Local usage and context estimates (2026-10-26)

- Add opt-in local search/read observation with CLI/MCP/Web/library attribution, separate body first-page/continuation and attachment counts, and read-only `usage` reports. Queries, bodies and attachment paths are not logged; recording stays disabled unless a process explicitly sets `SKILL_HUB_USAGE_LOG`.
- Add `context-cost` reports for metadata, complete SKILL.md and configurable initial-page size. Character/byte counts and a documented heuristic remain distinct from actual model tokens or billing; inspection does not record itself as usage. See ADR 0012.

### Explicit source migration (2026-10-26)

- Add single-Skill `migrate-source --source ...` preview/apply with a separate version-bound token. Require installed, canonical and new-source trees to match; preserve local edits by rejecting migration rather than adopting them as a clean baseline.
- Preserve the canonical directory, back up its previous source lock for existing rollback, and recheck source/lock drift before commit. Update checks report the recorded source and a remediation hint without guessing an upstream.

### Managed update safety (2026-10-25)

- Add metadata-only file/directory/mode diffs and deterministic version-bound `planToken` to managed update previews.
- **Breaking v0.x write-interface change:** update apply now requires the matching `--plan-token` (or core `planToken`) plus the existing confirmation gates. Local/upstream/selected-source/target drift rejects the old plan; install/adopt/rollback retain their existing flow. See ADR 0011 and the unified management guide.
- Retain strict staging/backup/rollback and detect non-cooperating lock edits before commit; process-crash recovery is not newly guaranteed.

### Dependency updates (2026-10-09)

- Merge MCP SDK1.32.1 and pinned checkout7.0.1 / pnpm-action6.1.0 / setup-node7.0.0 after updated-head CI; retain Node20/22 project matrix.
- Keep the failing grouped major development-toolchain upgrade unmerged.
- Document that remote MCP requires a future authenticated Streamable HTTP service; current stdio/Web REST do not provide it.


### Added

- Managed local/public GitHub installation, adoption and updates with source locks, full-tree hashes and local-edit protection.
- Scope/provenance, persistent BM25 freshness checks and explain/path/history diagnostics.
- Read-only progressive Skill and attachment access over CLI/MCP and a local Web viewer.
- Taxonomy rules and optional model-provider/status infrastructure.
- Opt-in TypeSafe/Jev Choice routing with confidence, selected probability, advice and BM25 fallback.
- Static risk audit and CLI/MCP/HTTP regression fixtures.
- Opt-in isolated OpenCode launcher and live acceptance scripts.
- Public-source documentation, MIT license, contribution/security policies, GitHub issue/PR templates, CI and Dependabot configuration.

### Fixed

- Explicit empty TypeSafe keys no longer inherit environment credentials; candidate-build failures fall back to BM25.
- Nested Web attachment paths are not duplicated; audit reports omit source lines and mark incomplete scans.
- MCP routing instruction regression expectations match task-content discovery.

This repository is distributed from source at v0.1.0. No npm publication or downloadable host configuration is promised by this changelog.

### Streamable HTTP (unreleased; next minor release)

- Add an independently started, stateless POST/SSE MCP entry with shared read-only handlers; existing stdio full/runtime behavior remains compatible.
- Require Bearer authentication and Host/Origin validation; limit body/concurrency/deadlines, clean up disconnected requests, and expose only three runtime tools with server path diagnostics removed.
- Add real SDK HTTP fixture acceptance and hosting guidance. Public deployment, OAuth, npm publication and host-app compatibility remain separate acceptance work.

### npm distribution candidate

- Generate a standalone command tarball with explicit production files and local internal module mappings; source workspaces stay private. No install hooks or internal registry packages are required.
- Add actual npm installation/exec and CLI/MCP/Web acceptance to CI; align source/protocol versions to 0.2.0 while registry publication remains pending.
- Fix installed HTTP bin symlink startup and CLI bundled-template lookup.
