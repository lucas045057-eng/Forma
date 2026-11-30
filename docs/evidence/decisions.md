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
- **流程瘦身**：~~每任务 Reviewer 只读审查上限从 5 轮压至 1–2 轮~~（已被 D04 取代：恢复为 5 轮）；原 3 份验收文档合并精简为 `docs/evidence/verification-summary.md`。

## D04 Reviewer 审查上限恢复为每任务 5 轮（2026-11-30，用户指定）
- **决定**：自 T03 起，Codex Reviewer 每任务最多 5 轮，仍只拦截 P0/P1 实质缺陷；第 5 轮仍未通过时标记 `[!]`、保存现场并暂停依赖任务。取代 D03 中「1–2 轮」的流程瘦身条款，其余 D03 内容不变。
- **原因**：T02、T03 在 2 轮封顶后仍各有真实 P1 待复核，需要用户逐次授权额外复审；用户决定直接放宽上限。
- **计数**：T03 已完成 2 轮，正在进行的定向复核计为第 3 轮。
