# 边说边指 · 验收核对汇总（AC-01 ～ AC-14）

> 状态：T01–T06 已全部完成并合入分支 `feat/point-speak`。2026-12-01 起部署于 Vercel 生产环境 <https://forma-point-speak.vercel.app>（接口级检查见 §2.1）；作者已在线上完成 12 轮真机实测（按住空格 6 轮 + 自动听写 6 轮，见 [`live-trials-report.md`](./live-trials-report.md)），11 轮主测同条件回放见 [`comparison.csv`](./comparison.csv)，根目录 [`recipe.md`](../../recipe.md) 已定稿。`82ba385` 之后的本地提交（resolver 修复、指代词扩展、重采样预计算与新证据）需推送并重新部署后复核线上一致性（见 AC-12）。  
> 本文严格遵守 [PRD FR-09](../point-speak/PRD.md)：绝不将合成音频/合成 E2E 冒充真人实测证据，亦不预先填写尚未发生的线上链接或真人实验数据。

---

## 1. 工程与产品验收矩阵（AC-01 ～ AC-14）

| AC 编号 | 验收要求 | 当前状态 | 已验证事实与文件/命令证据 |
|---|---|---|---|
| **AC-01** | 公开 Vercel 链接可用 | **PASS** | 生产地址 <https://forma-point-speak.vercel.app>（Vercel Git 集成，生产分支 `feat/point-speak`，Build Output API v3：[`vercel.json`](../../vercel.json) + [`build.mjs`](../../scripts/point-speak/build.mjs)）。未带任何登录态请求首页返回 `200`（标题「边说边指 · 木间香薰商品页」），未见登录拦截；接口检查见 §2.1。作者已在线上用真实麦克风完成 12 轮改色/移动实测（[`live-trials-report.md`](./live-trials-report.md)）。 |
| **AC-02** | 视觉保真且范围收敛 | **PASS** | [`apps/studio/point-speak.html`](../../apps/studio/point-speak.html)、[`PointSpeakScene.tsx`](../../apps/studio/src/point-speak/PointSpeakScene.tsx)、[`App.tsx`](../../apps/studio/src/point-speak/App.tsx) 在同页渲染受控版「木间 · 雪松无火香薰」商品页（3 个 `<Button>` 实例 A/B/C + 3 张卖点卡片 + 纯 CSS 商品视觉 + 留白区）；界面无填 Key 表单，诊断面板默认收起。[`arch-guard.test.ts`](../../apps/studio/src/arch-guard.test.ts)（8 项）验证首屏静态导入图不含 Three.js 与 `agora-rtc-sdk-ng`。 |
| **AC-03** | 实例隔离与全量坐标采集 | **PASS** | [`pointer-tracker.ts`](../../apps/studio/src/point-speak/pointer-tracker.ts) 在画布内任何区域（含悬停元素上）同时记录 `point` 与 `elementId`（离开画布后置 `point: null`），通过 8/8 Chromium 裁剪/重排回归（`pnpm check:pointer-reflow:point-speak`）与 E2E SC-01（仅改 A/B，第 3 个同源实例 C 保持原背景色 `rgb(117, 96, 68)`）。 |
| **AC-04** | 凭据核实与时间/职责有据 | **PASS** | M0 探针 [`capability-probe.md`](./capability-probe.md) 与纠错留证 [`ai-factchecks.md`](./ai-factchecks.md)（FC-01～FC-08）锁定路径 II（`local-16k-sidecar`，[`decisions.md`](./decisions.md) D02）：废除静音僵尸 MLLM，Agora 负责 `ps_*` 独立频道与 RTC 音频上行状态，浏览器 `16kHz` PCM16 WAV 重采样后经词时间 ASR（线上 Deepgram `nova-3`，默认 `gemini-3.5-transcribe`）获取按 UTF-8 字节跨度对齐的词级时间。T03 浏览器共享音轨验证见 [`browser-audio-check.md`](./browser-audio-check.md)。 |
| **AC-05** | 多指代、移动落点与撤销可用 | **PASS** | E2E（[SC-01/SC-02](../../tests/point-speak/point-speak.spec.ts)）与单测验证同句双「这个」独立改色、`move_to` 渲染可视化落点标记（`data-testid="landing-marker"`）、边界钳制与整轮撤销恢复全部修改前坐标；`--env` 本地真实上游链路也已跑通双「这个」改色回执「已修改：A 背景 → 红色；B 背景 → 蓝色」。 |
| **AC-06** | 五种情况均已完成真人测试 | **PASS** | 线上共 12 轮真机实测：按住空格 6 轮（SC-01～SC-05 + SC-05 三卡片匀速快扫补录）与自动听写 6 轮（含如实保留的 `800 ms` SC-03 与失手预演 `turn-23`）。逐轮指标见 [`trials.csv`](./trials.csv)（严格分列 `wordOnsetErrorMs` 与 `gestureSpeechGapMs`），报告见 [`live-trials-report.md`](./live-trials-report.md)，脱敏原始轨迹见 [`live-traces/`](./live-traces/)；按 [`manual-test-script.md`](./manual-test-script.md) 与冻结配置 [`experiment-config.json`](./experiment-config.json) 执行。合成样本仍只在 `synthetic-replay-sample`（标 `synthetic`），不混入真人数据。 |
| **AC-07** | 不确定性澄清闭环一致 | **PASS** | 共享单测（`packages/shared` 126/126）、[`engine.test.ts`](../../apps/studio/src/point-speak/engine.test.ts) 与 Playwright E2E 验证：候选竞争触发澄清条（`data-testid="clarify-bar"`）并在画布高亮多个候选，点击候选局部确认原子提交，不发第二次 `/api/align-and-edit`；取消/超时不修改场景。 |
| **AC-08** | 无重复或跨轮过期执行 | **PASS** | [`turn-coordinator.ts`](../../apps/studio/src/point-speak/turn-coordinator.ts) 与 [`engine.ts`](../../apps/studio/src/point-speak/engine.ts) 通过单调 `turnId`、`revision`、代次计数与 `expectedSceneVersion` 守卫防止重复提交，并在 E2E 中验证「处理中点击重置后，迟到响应被丢弃且画布不变」。 |
| **AC-09** | 访客会话与服务端凭据隔离 | **PASS (本地/隔离包 + 线上接口级 + 线上真机导出)** | [`session.ts`](../../server/point-speak/session.ts) / [`agora.ts`](../../server/point-speak/agora.ts) / [`http.ts`](../../server/point-speak/http.ts) / [`redact.ts`](../../server/point-speak/redact.ts)（服务端单测 32/32）+ 隔离零 `node_modules` 函数 smoke check（缺凭据/缺 `APP_ORIGIN`/非法证书均 `503 NOT_CONFIGURED`，跨源 `403 FORBIDDEN_ORIGIN`，篡改/过期 `401`）+ **本地真实 Agora RTC 双浏览器上下文验证**（各自获得独立 `ps_*` 频道与 `pst1.*` 令牌，停止访客 2 后访客 1 保持在线，导出 JSON 与 `git diff` 凭据扫描 0 命中）。线上 12 轮真机导出的 [`live-traces/`](./live-traces/) 凭据与本机路径扫描 0 命中；线上无痕双浏览器并发互不影响的终验未单独留证。 |
| **AC-10** | 替代方案同条件聚焦比较 | **PASS** | [`scripts/point-speak/replay.mjs`](../../scripts/point-speak/replay.mjs) 直接复用共享纯函数 `resolveMentions + compileEditPlan` 在同条件下对比 `instant` 与 `bounded-lookback`，输出区分 `mode=replay` 与 `sourceMode`，11 轮真人主测同条件回放结果见 [`comparison.csv`](./comparison.csv) 与 [`comparisons.md`](./comparisons.md)：`instant` 6 命中 / 1 静默盲改 / 4 未命中，`bounded-lookback` 8 命中 / 0 静默误改 / 3 澄清 / 0 未命中。 |
| **AC-11** | `recipe.md` 合规且含一手证据 | **PASS** | 根目录 [`recipe.md`](../../recipe.md) 已定稿：剔除代码块与 `<picture>`、链接按显示文本计，纯汉字 1,497（`≤ 1500`），汉字 + 英文/数字 token 1,815；全部 30 条相对链接指向已跟踪文件。§2 链接 4 张真实 AI 对话截图，完整核验链见 [`ai-factchecks.md`](./ai-factchecks.md)（FC-01～FC-08）。 |
| **AC-12** | 部署、代码与文档严格一致 | **部分完成** | 严格遵守自然原子提交与 `.gitignore` 状态隔离（`.ai-workflow/`、`.vercel/`、`test-results/` 均不入库）。`82ba385` 已推送并由 Vercel 部署成功，线上静态包与此前一致；此后的本地提交推送并重新部署后，需再核验线上版本、代码链接与 `recipe.md` 三者一致。 |
| **AC-13** | 必要自动化验证通过 | **PASS** | 最近一次全量运行 `pnpm check:point-speak`（代码与 `030bca75` 相同；含类型检查、`@spatial/shared` 126/126、`@spatial/studio` 266/266、`server/point-speak` 32/32、`probe-offline-check.mjs` 15/15、Vite+esbuild 构建与凭据扫描、Chromium 合成 E2E 7/7）与 `pnpm replay:point-speak`（11 轮真人主测）全部通过。 |
| **AC-14** | 精简验收汇总完整 | **PASS** | 本文即 AC-01～AC-14 唯一汇总，已按 T06 实测结果原地更新。 |

---

## 2. 本地生产构建 + 真实云端上游联调实测（`synthetic` 音频）

在正式部署 Vercel 前，对完整打包产物（`dist/point-speak` + `.vercel/output/functions/api/**.func/index.mjs`）运行同源服务并接入真实环境变量（不含 `--synthetic-e2e` 桩），注入仓库 M0 合成中文录音（[`synthetic-native.wav`](./probe-samples/2026-11-30T12-31-24-503Z/synthetic-native.wav)）：

- **双访客真实 Agora RTC 隔离**：两个独立 Chromium 上下文先后点击「开始」，均成功加入真实声网国际版 RTC 并显示「已连接 · RTC connected」，分配到不同独立频道（`ps_700ff9a32dd0` vs `ps_b0929f4b4e70`）、`evidenceMode: "live"`；跨源 `Origin: https://evil.example.com` 返回 `403 FORBIDDEN_ORIGIN`，篡改 `pst1.*` 后调用 `/api/copilot/leave` 返回 `401 SESSION_INVALID`；访客 2 点击「停止」后访客 1 保持在线。
- **端到端对齐（真实 `16kHz` 重采样 + 真实 `models/gemini-3.5-transcribe` + 确定性规则）**：
  - 首次请求遇到上游瞬时 `HTTP 429`：前端正确给出明确非静默错误「未执行：词时间转写失败（HTTP 429）」，未改动场景任何颜色，导出 JSON 凭据扫描 **0 命中**。
  - 复测一次成功返回 HTTP `200`：上传 `wavBytes: 123564`（约 3.86 秒 16kHz 单声道 PCM16 WAV），本地重采样耗时 `resampleMs: 331 ms`，Gemini 转写 `timingRequestMs: 4168 ms`，确定性规则解析 `intentRequestMs: 0 ms`（`intentParser: "deterministic-rule"`），端到端 `responseLatencyMs: 4517 ms`，转写文本「这个改成红色。这个改成蓝色。」，成功产出 `planStatus: "ready"` 与两步操作（`btn-buy -> #d64541`、`btn-save -> #2f6fd6`），页面呈现回执「已修改：A 背景 → 红色；B 背景 → 蓝色」。
  - **注**：该次联调音频来自合成 `.wav` 假麦克风，仅用于工程链路真实性核验，**不计入 T06 真人 `trials.csv`**。

### 2.1 线上接口级检查（2026-12-01，<https://forma-point-speak.vercel.app>）

以 `curl` 直接请求生产部署（无浏览器、无登录态）：

| 检查 | 结果 |
|---|---|
| `GET /` | `200 text/html`，未见登录拦截 |
| `POST /api/copilot/sessions`，`Origin: https://evil.example.com` | `403 FORBIDDEN_ORIGIN` |
| `POST /api/copilot/sessions`，无 `Origin` | `403 FORBIDDEN_ORIGIN` |
| `POST /api/copilot/sessions`，本站 `Origin`，连续 2 次 | `200`，`evidenceMode: "live"`，两次分别得到独立频道 `ps_009a056091a2` / `ps_0231dedc4b70` 与各自的 `pst1.*` 会话令牌 |
| `POST /api/align-and-edit`，无会话令牌 | `401 SESSION_INVALID` |
| `POST /api/copilot/leave`，伪造/篡改 `pst1.*` | `401 SESSION_INVALID`（会话签名校验失败） |
| `GET /api/nope` | `404`（`/api/*` 不被静态 fallback 吞掉） |
| 首页 HTML 与全部 `/assets/*.js`（约 277 KB）凭据扫描（`AIza…`、`AQ.…`、`pst1.…`、`007eJx…`、密钥变量名、本地真实证书/Key 值） | `0` 命中 |

此后作者已在线上用真实麦克风完成 12 轮实测，导出 JSON 凭据扫描 0 命中（见 AC-06 / AC-09）；无痕浏览器双访客 RTC 连接/停止互不影响仍未在线上单独留证。

---

## 3. 已知客观限制与后续事项

1. **外部 API 限流与长尾耗时**：实测 `models/gemini-3.5-transcribe` 单次词时间转写约 `3–4.2 s`（占整轮延迟 90%+），且存在偶发上游 `HTTP 429` 瞬时限流（服务端对 `429/503` 仅做 1 次 `600 ms` 有界重试并在诊断中如实记录；重试后仍失败照常返回 `502` 由用户重试）。线上随后切换为 Deepgram `nova-3`：11 轮主测转写 `82–1264 ms`（中位 `269 ms`），连续实测未再遇 `429`；Gemini 保留为默认可选。
2. **重采样与客户端时序**：线上真机主线程抗混叠下采样实测 `183–635 ms`；本地已改为按采样率缓存多相 FIR 系数（5 s / 48 kHz 音频 `187 → 7 ms`，与原公式逐点误差 `< 1e-6`），推送部署后需在线上复测；硬件采集延迟 `captureOffsetMs` 在浏览器环境显式置为 `null` 并在诊断中透明展示未知项。
3. **后续事项**：
   - 线上无痕双浏览器并发互不影响的终验未单独留证（本地真实 RTC 双上下文已验证，见 §2）；
   - `82ba385` 之后的本地提交推送并重新部署后，复核线上版本与文档一致（AC-12）。
