# 边说边指 · 架构与工程决策记录

## D01 服务端采用 Vercel Build Output API v3 打包零外部依赖函数（2026-11-30）
- **决定**：路由处理器采用标准 Web `Request → Response` 编写在 `server/point-speak/routes/`，`pnpm build:point-speak` 用 `esbuild` 将其连同 `@spatial/shared` 与 `agora-token` 打包为独立的 `.vercel/output/functions/api/**.func/index.mjs`，静态前端输出到 `.vercel/output/static`（同步保留 `dist/point-speak` 供本地同源服务与 E2E 使用）。
- **原因**：避免 Vercel 默认编译根 `api/*.ts` 时出现 monorepo 子包解析失败与 CJS `agora-token` 兼容风险；`.vercel/output/config.json` 显式保障 `/api/*` 绝不被静态路由吞掉。

## D02 M0 二选一锁定「路径 II（16kHz 本地音频 + 词时间旁路）」并消灭静音僵尸 MLLM（2026-11-30，v1.1）
- **主链路选择**：核查官方规范与 R1 实测后，确认 Agora `user.transcription` 不含用户逐词声学起始偏移（`WORD` + PTS 仅针对助手下行 TTS 卡拉 OK 高亮），且当前凭据不含第三方级联流式 TTS Key（`mllm` 模式亦不支持 `/speak`，见 [`ai-factchecks.md`](./ai-factchecks.md) FC-01/FC-03）。因此锁定**路径 II（`local-16k-sidecar`）**。
- **Agora 真实职责与僵尸 Agent 清理**：废除旧方案在后台空转一个 `output_modalities:["text"]` 静音 Gemini Live MLLM Agent 的做法；线上由 `/api/copilot/sessions` 为每位访客分配独立频道并签发短期 `AccessToken2` + HMAC `sessionToken`，浏览器通过 `AgoraRTC` 建立真实 RTC 音频上行连接与连接状态监控，界面仅展示单一权威识别与执行回执，彻底消除双套 VAD / 双套字幕打架。
- **词时间与低延迟意图**：前端强制真实重采样为 `16kHz` 单声道 PCM16 WAV 调用 `gemini-3.5-transcribe`；意图解析采用**确定性中文指代语法规则优先（`< 5ms`）+ OpenAI 兼容端点（`gpt-6.1-sol`）轻量兜底**，将单轮串行延迟压到最低。
- **`leave` 幂等规则**：HTTP 2xx、404，或 HTTP 400 `ErrConflict` 且 `reason` 明确肯定正在关闭/已停止（排除含 `not` 等否定词）视为已结束；其余状态码视为失败。

## D03 采用同页受控「木间香薰商品页」画布 + 单 Vite 构建 + 瘦身协作流（2026-11-30，v1.1）
- **画布与构建**：直接复用 `templates/product-page`（「木间 · 雪松无火香薰」商品页）的真实版式、3 个共享 `<Button>` 实例、3 张卖点卡片与纯 CSS 琥珀瓶占位图（剥离 `@spatial/scene-renderer` Three.js 重包），在同一页面画布容器内直接挂载受控状态与**移动可视化落点标记**。砍掉不必要的跨 iframe 与双 Vite 构建，使指针事件与音频锚点天然共享同一页面 `performance.now()` 单调时钟，且画布内无论是否悬停在元素上均强制同时记录 `point` 与 `elementId`。
- **验收精简**：原 3 份验收文档合并精简为 `docs/evidence/verification-summary.md`。

## D04 Reviewer 审查上限曾临时放宽至 5 轮（已由 D05 取代）
- **背景**：T03 期间曾将上限调至 5 轮，实测导致 R3–R6 陷入耗费近 1 小时的“补丁诱发型极端 DOM 瞬移挑刺循环”（首版编码 28 分钟 vs 复审往返 125 分钟）。

## D05 T03 裁剪校验闭环放行，自 T04 起严格执行「2 轮封顶 + 尾项自修放行」（2026-11-30，用户拍板）
- **决定**：
  1. 补齐 `pointer-tracker.ts` 裁剪/遮挡下的 `container.contains(topHit)` 校验并通过 Chromium 8/8 回归与 Studio 220 项单测后，直接将 **T03 标记 `[x]` 解封放行**，不再发起第 7 轮审查。
  2. 自 **T04** 起，Codex Reviewer 统一使用 `reasoningEffort: "high"`，**严格 2 轮封顶**：第 1 轮全量抓实质缺陷；第 2 轮仅核对第 1 轮修复与直接回归，禁止构造脱离受控单页真实交互的多条件瞬移假想案例；第 2 轮剩余可修小尾项由 Main 直接修复并补单测放行，**不再递归发起第 3 轮+**。
