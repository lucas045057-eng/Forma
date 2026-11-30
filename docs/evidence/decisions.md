# 边说边指 · 决策记录

## D01 无根 `api/*.ts`，改用 Build Output API v3（2026-11-30）
- 决定：路由处理器放在 `server/point-speak/routes/`（Web `Request→Response`），`pnpm build:point-speak` 用 esbuild 打包成零外部依赖的 `.vercel/output/functions/api/**.func/index.mjs`，静态资源输出到 `.vercel/output/static`（同时保留 `dist/point-speak` 副本供本地服务）。
- 原因：Vercel 自动编译根 `api/*.ts` 时，`.ts` 后缀导入与 workspace 包解析不可靠；CJS 依赖 `agora-token` 需要打包进函数。TechStack §2/§10 允许记录等价路径。Advisor 节点 1 同意并补充 `.vc-config.json`/路由细节。
- 映射：`api/copilot/sessions.ts` → `server/point-speak/routes/sessions.ts`；`api/copilot/leave.ts` → `routes/leave.ts`；`api/align-and-edit.ts` → `routes/align-and-edit.ts`；`vercel.json` → `.vercel/output/config.json`（由构建脚本生成）。
- 本地：`pnpm dev:point-speak` 用小型 Node 同源服务器挂载同一批打包后的处理器（本机无 Vercel CLI）。

## D02 时间与意图 provider（T01 实测后冻结，configVersion v1）
- 时间：Gemini `gemini-3.5-transcribe`（Interactions API，verbatim + `timestamp_granularities:["word"]`，内联 16 kHz WAV）。
- 意图：OpenAI 兼容端点（`INTENT_PROVIDER=openai-compatible`）。原计划优先同 Key Gemini；实测 6/6 用例中兼容端点全部首次成功、含重试总耗时 ≤6.0 s，而 Gemini 候选当日出现 503/429/超时（flash-lite 单次 27.2 s、2/6 需重试），因此改选。证据见 `capability-probe.md` §3。
- Agora `leave`：2xx 成功；404 或 400 + `ErrConflict`（已在关闭）视为已结束；其余为失败。
