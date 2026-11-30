# 边说边指 · TASKS（v1.1 精简基线）

> 依据：[PRD.md](./docs/point-speak/PRD.md) v1.1 / [TechStack.md](./docs/point-speak/TechStack.md) v1.1（2026-11-30）。分支 `feat/point-speak`，代码基线 `4a19c714`（工作树 `.worktrees/point-speak`）。
> 协作：人主导核心判断、一手文档核查、样本取舍与 `≤1500` 字 `recipe.md`；Main 单写手串行实现；Codex Reviewer **严格 2 轮封顶**（`reasoningEffort: high`，R1 全量抓实质 Bug、R2 仅核对修复与回归，尾项自修补单测直接放行，不再送第 3 轮+）；Advisor 按需介入。
> 状态：`[ ]` 待办 · `[~]` 进行中 · `[x]` 已完成 · `[!]` 阻塞。运行缓存见 `.ai-workflow/`（已入 `.gitignore`，不入库）。

## 任务清单

### [x] T01 M0 凭据核实、能力探测与一手纠错留证
- **文件**：`scripts/point-speak/{probe,probe-offline-check}.mjs`、`package.json`、`docs/evidence/{capability-probe,decisions,ai-factchecks}.md`、`docs/evidence/probe-samples/`（脱敏归档）。
- **产出**：盘点真实可用凭据边界；完成 Agora Token/REST/生命周期、`gemini-3.5-transcribe`（16kHz vs 24kHz 词级偏移、单字切分、UTF-8 字节下标）与意图候选实测；锁定**路径 II（`local-16k-sidecar`）**、消灭后台静音僵尸 MLLM Agent、确立「确定性中文指代规则优先 + 兼容端点兜底」；归档 5 条一手官方文档核查与 AI 纠错原稿（`ai-factchecks.md`）。
- **门禁**：`node --check scripts/point-speak/probe.mjs && pnpm test:probe:point-speak`（15/15 离线回归通过，含参数报错零密钥回显、`leave` 否定句拦截、`--only=agora` 凭据检查）；全量归档文件敏感值扫描命中为 0。

### [x] T02 共享契约、确定性意图规则与纯函数对齐闭环
- **文件**：`packages/shared/package.json`（子路径导出）、`packages/shared/src/deixis.ts`（契约与运行时校验）、`packages/shared/src/point-speak/{mentions,intent-rules,resolver,plan,apply}.ts` 及 `*.test.ts`。
- **产出**：
  - `PointerSample` 强约束（画布内即使 `elementId !== null` 也必须带有效 `point`）；
  - `extractMentions`（UTF-8 字节跨度还原 UTF-16 下标、相邻单字「这」「个」/「这」「里」合并、重复指代词保序）；
  - `parseIntentByRule`（毫秒级确定性解析「把?这个/那个改成X色」「把?这个/那个挪到/移到这里/那里」及多子句组合，未命中时返回 `null` 交由服务端轻量模型兜底）；
  - `resolveMentions`（唯一纯函数实现 `instant` 与 `bounded-lookback`，区分 `ENTITY` / `LOCATION`，冲突进入 `ambiguous`）；
  - `compileEditPlan`、`applyEditPlan`（产出边界钳制后的 `center`、`requestedPoint` 与可视化落点 `landingMarkers`，校验 `sceneVersion` / `turnId` / `planId` 去重，整轮原子提交与单轮快照撤销）及无重转写澄清闭环 `confirmCandidate`。
- **门禁**：`pnpm --filter @spatial/shared typecheck && pnpm --filter @spatial/shared test`（覆盖元素上取 `point`、`A→B→A`、离开回看、多元素划过歧义、版本过期、重复提交、澄清确认不重转写）。

### [x] T03 音频采集、16kHz 强制重采样、同页时钟映射与音轨/VAD 早测
- **文件**：`apps/studio/src/point-speak/audio/{capture-worklet,ring-buffer,resample-16k,wav,clock-map,vad}.ts`、`apps/studio/src/point-speak/{pointer-tracker,turn-coordinator,trace}.ts` 及单测。
- **产出**：
  - 20s 音频环形缓冲（含 200ms 前保护垫 / 150ms 后保护垫）；
  - **强制真实抗混叠下采样至 `16000 Hz` 单声道 PCM16 WAV**（严禁只改 WAV 头，同时保留 `sourceSampleRate` 与 `sourceStartFrame` 在原始采集帧域拟合页面 `performance.now()` 线性时钟映射）；
  - 本地 VAD（`600ms` 起步，单轮单次封口）+ **手动「说完 / 结束本句」兜底触发**；
  - 同页画布 `pointer-tracker`（30s 历史，`enter/leave/layout` 即时记录，画布内元素上同步记录 `point + elementId`）；
  - 脱敏诊断与导出 `trace.ts`；在真实 Chromium 页面实测共享麦克风轨道接入 `AgoraRTC` + `AudioWorklet` 无静音帧/释放冲突及中文停顿切句表现，结果回填 `docs/evidence/capability-probe.md`。
- **门禁**：遵守 `apps/studio/src/arch-guard.test.ts` 零棘轮约束；studio 单测与类型检查全绿。

### [x] T04 同页受控「木间香薰商品页」画布、可视化落点标记与试用页 UI
- **文件**：`apps/studio/point-speak.html`、`apps/studio/vite.point-speak.config.ts`、`apps/studio/src/point-speak/{main,App,PointSpeakScene,LandingMarkers,agora-transport,api,point-speak.css}.ts(x)`。
- **产出**：
  - 同页直接渲染受控版「木间香薰商品页」（复用 `templates/product-page` 的暖米纸面版式、3 个共享 `<Button>` 实例、3 张卖点卡片、纯 CSS 琥珀瓶视觉占位与留白区，剥离 Three.js 依赖；挂载稳定 `data-el-id` 与清晰实例徽标 A～F）；
  - 受控背景改色（自动计算可读前景对比色）与受控中心位移；
  - **可视化落点标记层（`LandingMarkers`）**：执行 `move_to` 或位置/目标澄清时在画布短暂标出目标十字准星/脉冲圆点（含边界钳制提示）；
  - 真实 Agora RTC 独立频道连接（无后台静音僵尸 MLLM，无双套字幕打架）、开始/停止、「结束本句」按钮与快捷键、统一识别文本/回执、候选高亮澄清条、整轮撤销/重置、默认收起的诊断导出面板。
- **门禁**：入口依赖图不含旧工作台重模块，首屏静态懒加载 Agora SDK，`arch-guard.test.ts`、类型检查与单入口构建通过。

### [~] T05 无状态服务端、单入口生产构建、离线回放与 E2E 门禁
- **文件**：`server/point-speak/{session,agora,timing-provider,intent,align}.ts`、`server/point-speak/routes/{sessions,leave,align-and-edit}.ts`、`scripts/point-speak/{build,dev-server,replay}.mjs`、`playwright.point-speak.config.ts`、`tests/point-speak/*.spec.ts`、根 `package.json`。
- **产出**：
  - 无状态 HMAC-SHA256 会话签名与独立频道 `AccessToken2` 签发（`/api/copilot/sessions`、`/api/copilot/leave` 幂等回收与来源校验）；
  - 自包含 `/api/align-and-edit`（1.25MiB WAV / 2MiB 请求体门禁、`gemini-3.5-transcribe` 16kHz 词时间、确定性规则优先 + 兼容端点轻量模型兜底、共享纯函数对齐）；
  - 单 Vite 构建 + `esbuild` Build Output API 函数打包（`pnpm build:point-speak`、`pnpm dev:point-speak`）；
  - 离线同条件回放对比脚本 `pnpm replay:point-speak`（共享纯函数对比 `instant` vs `bounded-lookback`）；
  - 生产构建 Playwright E2E（覆盖多实例改色隔离、元素内 `point` 采集、移动与可视化落点标记、高亮澄清无重转写提交、整轮撤销、迟到/重复幂等、双访客会话隔离）。
- **门禁**：`pnpm check:point-speak` 全绿；构建产物与测试归档敏感凭据扫描命中为 0。

### [ ] T06 Vercel 部署、真人五场景实测与 ≤1500 字 `recipe.md` 交付
- **文件**：`docs/point-speak/recipe.md`、`docs/evidence/{experiment-config.json,trials.csv,comparison.csv,verification-summary.md,manual-test-script.md}`。
- **产出**：
  - 部署 Vercel 公开免登录环境并实测双会话隔离与麦克风连麦；
  - 作者按测试脚本完成 SC-01～SC-05 真人采集与独立人工词起始标注，运行同条件回放产出 `trials.csv` 与 `comparison.csv`（严格分列 `wordOnsetErrorMs` 与 `gestureSpeechGapMs`）；
  - 定稿 `≤1500` 字 `recipe.md`（聚焦最锋利的一组对比 + 1～2 个代表样本，引用 `ai-factchecks.md` 真实纠错原稿）与精简合一的 `verification-summary.md`；
  - 以最终 commit/tag 重新触发 Vercel 生产部署，核验线上部署版本、代码链接与 `recipe.md` 三者 100% 一致。
