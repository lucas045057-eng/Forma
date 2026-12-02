# Forma「边说边指」实现笔记

**在线试用**：<https://forma-point-speak.vercel.app>（免登录/免 Key，桌面 Chrome/Edge）  
**最短试用**：点「开始」等 `已连接` → 边指 **A→B** 说「把这个改成红色，这个改成蓝色」或 **A→留白**「把这个挪到这里」（停 1 s/`Enter` 封口；环境吵切「按住空格说」，松开即交）→ 展开「诊断」看时间轴与导出 JSON。

---

## 1. 怎样实现？

**开发工作流**：先由 GPT-6 Pro 与 Gemini Neon 基于源码分产 `PRD`/`TechStack`，Carbon 裁决基线；写业务代码前先跑 [`probe.mjs`](scripts/point-speak/probe.mjs) 锁定时间源与粒度。正式开发由 Opus 5.5 串行实现测试、Astra 6.2 独立复审、Carbon 关键裁决。

**具体实现**：旧版「先点再说」只传一个选中元素，无法处理一句话里的多个「这个」。我的核心做法是不信网络到达时刻，而是把**录音里的词起音**和**画布上的鼠标轨迹**统一换算到浏览器的 `performance.now()` 时间轴上，按时间对号入座：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/point-speak/forma-point-speak-dataflow-dark.svg" />
  <img alt="Forma「边说边指」端到端数据流" src="./docs/point-speak/forma-point-speak-dataflow.svg" />
</picture>

以一次真机提问 **「把这个改成红色把这个改成蓝色」**（`ptt-sc01-turn-1`，鼠标先指 **A** 再移到 **B**）为例，整句顺着上图从左到右走完只需 4 步：

1. **同源采集（图 01–02）**：点击「开始」后，[`sessions.ts`](server/point-speak/routes/sessions.ts) 签发无状态独立频道 `ps_*` 与 `AccessToken2`，[`agora-transport.ts`](apps/studio/src/point-speak/agora-transport.ts) 通过声网 RTC 打开单轨麦克风（`AEC/ANS/AGC`）并共享给本地音频采集（仅做鉴权与采集，不挂空转后台 Agent，见 §2）。同时，[`pointer-tracker.ts`](apps/studio/src/point-speak/pointer-tracker.ts) 持续记下 30 秒鼠标轨迹（`enter/leave` 立即落盘 `point + elementId`），[`clock-map.ts`](apps/studio/src/point-speak/audio/clock-map.ts) 实时拟合音频采样帧到 `performance.now()` 的换算直线（真机误差 `3.8–23.0 ms`；因浏览器缺 `getInputTimestamp()`，硬件采集偏移 `captureOffsetMs` 诚实置 `null`）。
2. **切片转写拿词时间（图 03）**：说完封口（停顿 1 s 或松开空格）后，浏览器用零群延迟 Sinc 重采样为 `16 kHz` WAV 上传；[`timing-provider.ts`](server/point-speak/timing-provider.ts) 调 Deepgram `nova-3` 拿回逐词起音（实测中文 `80 ms` 步进，设 `50 ms` 下限防脆边界），[`align.ts`](server/point-speak/align.ts) 拦截起始时间超出录音总长的幻觉词。
3. **按时间对号入座（图 04）**：[`mentions.ts`](packages/shared/src/point-speak/mentions.ts) 按 UTF-8 字节映射抽出两个「这个」，换算到网页时钟分别是录音第 `1.20 s` 与 `2.72 s`；[`resolver.ts`](packages/shared/src/point-speak/resolver.ts) 回查轨迹——`1.20 s` 时鼠标正停在 **A**，直接绑定并截断 A 的停留防干扰后半句，`1.52 s` 后到 `2.72 s` 时鼠标已移到 **B**，稳稳绑定 B（若开口时刚移开，则在 `1500 ms` 内回看主停留并过滤 `< 80 ms` 擦边）。
4. **原子执行或零重录澄清（图 05）**：规则解析 `0 ms` 产出改色计划，由 [`apply.ts`](packages/shared/src/point-speak/apply.ts) 一次性生效并支持整轮撤销；遇到多元素冲突则停在 [`ClarifyBar.tsx`](apps/studio/src/point-speak/ClarifyBar.tsx) 点选确认，无需重录重转写。

线上版仅保留同页受控「木间商品页」（剥离旧工作台与 Three.js），体感延迟花在重采样（`183–635 ms`）与 ASR（`82–1264 ms`），网络 RTT 不引入任何对齐抖动。

**新增代码与复现**（[`vercel.json`](vercel.json) 独立部署，配置 `.env.point-speak` 见 [`env.ts`](server/point-speak/env.ts)）：

```text
packages/shared/src/point-speak/   共享纯函数（mentions / resolver / apply）
apps/studio/src/point-speak/       前端采集、时钟映射与澄清条 UI（入口 point-speak.html）
server/point-speak/                无状态 API 与词时间转写（入口 align.ts）
scripts/point-speak/ & tests/      构建、探针、离线回放与 Playwright E2E
```

```dotenv
APP_ORIGIN=http://127.0.0.1:3101  # 线上部署填你的 Vercel 域名，否则接口返回 503
AGORA_APP_ID=...
AGORA_APP_CERTIFICATE=...
SESSION_SIGNING_SECRET=...
TIMING_PROVIDER=deepgram          # 或 gemini（配 GEMINI_API_KEY）
DEEPGRAM_API_KEY=...
```

```bash
pnpm install --frozen-lockfile
pnpm build:point-speak          # 构建静态包与无状态 API
pnpm dev:point-speak            # 启动于 http://127.0.0.1:3101
pnpm check:point-speak          # 类型、单测、凭据扫描与 E2E
pnpm replay:point-speak -- --input docs/evidence/live-traces --out-csv docs/evidence/comparison.csv
```

---

## 2. 怎样摸索？

最影响实现的一次核查，是确认**能不能直接从声网拿用户词时间**。AI 记混旧协议和接口模式时说得依然很肯定：看它说开 `TranscriptHelperMode.WORD` 能拿逐词时间，我就想用它定位两个「这个」；又看它说改完能调 [`/speak`](https://docs.agora.io/en/api-reference/api-ref/conversational-ai/speak) 让原 `mllm` 助手念回执。结果我真去翻了 [`SttMessage.proto`](https://docs.agora.io/en/realtime-media/speech-to-text/build/process-transcription-data/parse-data)、[`sub-render.ts#L736-L739`](https://github.com/AgoraIO-Conversational-AI/agent-client-toolkit-ts/blob/4bd25ab2799ddaa0e1a6f484a7fbcd37f56ab815/src/rendering/sub-render.ts#L736-L739)、[转录结构](https://agoraio.zendesk.com/hc/en-us/articles/43777229474836-What-s-the-structure-of-Conversational-AI-transcription) 和 [`/join`](https://docs.agora.io/en/api-reference/api-ref/conversational-ai/join)，发现 `WORD` 只给助手说话做卡拉 OK 高亮，拿不到用户的词时间；`mllm` 不支持 `/speak`，BYOK 级联缺第三方 TTS Key（追问见 [`agora-deep-research-prompt.jpg`](docs/evidence/AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/agora-deep-research-prompt.jpg)，AI 推荐流式与 Managed 混合见 [`ai-managed-mode-suggestion.jpg`](docs/evidence/AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/ai-managed-mode-suggestion.jpg)，实测仍无用户词时间）。两条路都不通，我就砍掉静音空转的后台 Agent，走浏览器 16 kHz 旁路（完整 AI 错判原证与一手核验见 [`ai-factchecks.md`](docs/evidence/ai-factchecks.md)）。

实测又连踩两个真机坑：一是**测试全绿不等于人能用**，裸麦峰值仅 `-42 dBFS`，VAD `0.6 s` 把话切成了「这个改」（[`vad-cutoff-debug.png`](docs/evidence/AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/vad-cutoff-debug.png)），修完收音又连撞免费 Gemini `429`，遂切 Deepgram `nova-3`；二是持续主机噪音（`-35~-45 dBFS`）导致自动听写反复抢麦，顺着能量 VAD 改了 6 轮越修越乱，最后果断回滚（`629ba2c`），改为新增「按住空格说」备选，只挑回 `ANS` 与服务端越界幻觉拦截（`ac6da7a→044a2b8`），底噪降至 `-65~-80 dBFS`。另外 Codex 复审第 3 轮起容易钻牛角尖，由 Carbon 裁决硬限两轮（[`codex复审判决.png`](docs/evidence/AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/codex%E5%A4%8D%E5%AE%A1%E5%88%A4%E5%86%B3.png)）。

---

## 3. 怎样验证？

**发散与底线**：除 32 轮复审抓出 126 条缺陷（[`codex-review-findings.md`](docs/evidence/codex-review-findings.md)）外，我还只给 Astra 6.2 源码令其挑 100 个缺点（夸张提示词能激发潜能），经 Carbon 筛出 5 套方案并行对比排雷；工程底线由 `pnpm check:point-speak`、[`browser-audio-check.md`](docs/evidence/browser-audio-check.md)（`9.8–11.2 ms`）与 [`verification-summary.md`](docs/evidence/verification-summary.md) 锁住。

**真人五场景**：每轮开口前先写目标，共留 **12 轮**（最新按住空格 PTT 6 轮 + 自动 VAD 6 轮，含 `800 ms` SC-03 与离手过晚预演 `turn-23`）。最新 PTT 五场景实测：**SC-01** A→B「把这个改成红色把这个改成蓝色」→ A 红 B 蓝（C 未动）；**SC-02** A→留白「把这个挪到这里」→ A 移至 `(517, 287)`（抖动 `≤ 2 px`）；**SC-03** D→E 快说「这个红这个蓝」（两词隔 `640 ms`）→ D 红 E 蓝；**SC-04** B→留白 `301 ms`「这个改成红色」→ 回看命中 B；**SC-05** 扫 B→A→C「这个改成蓝色」→ 触发澄清 `[A, B]`，补录扫 D→E→F（[`ptt-sc05-3cards-turn-1`](docs/evidence/live-traces/PTT-SC-05-3cards-turn-1.json)）→ 触发三元素澄清 `[E, D, F]` 防误改。实测对齐误差拆两账：模型起音偏早 `110–160 ms`，人手提前 `155–1764 ms`（完整 12 轮逐项数据、耗时、底噪与轨迹链接见 [`live-trials-report.md`](docs/evidence/live-trials-report.md) 与 [`trials.csv`](docs/evidence/trials.csv)）。

---

## 4. 怎样比较？

**判断依据**：编辑类交互错改一次比停下来问一次更伤体验，因此按 **零静默误改 > 容忍先指后说 > 冲突零重录恢复 > 抗噪与低延迟** 做三组核心对比（完整对照表、源码规则与逐例毫秒级拆解见 [`comparisons.md`](docs/evidence/comparisons.md)）：

- **指代对齐**（`instant` vs `bounded-lookback`）：用 [`replay.mjs`](scripts/point-speak/replay.mjs) 把 11 轮真人样本（6 PTT + 5 自动 VAD）同条件离线回放（[`comparison.csv`](docs/evidence/comparison.csv)）。手停稳时（SC-01～03）两者一致；但在匀速扫 D→E→F（`ptt-sc05-3cards-turn-1`）上 `instant` 静默改红 E，另 2 轮 SC-04（离元素 `301 / 442 ms`）与 2 轮缝隙 SC-05 上 `instant` 4 轮全未命中，`bounded-lookback` 准确召回 2 轮 SC-04 并让 3 轮 SC-05 进澄清条点选确认（零重转写），达成 **11/11 零误改、零失手**。
- **语音架构**（Agora v2.14 [Managed Mode](https://docs.agora.io/en/ai/build/managed-mode) vs 单轨 RTC + 预录词时间）：本地隔离实测（[`managed-mode-live-bench.json`](docs/evidence/managed-mode-live-bench.json)）证实其虽免第三方 Key 且可 `/speak` 播报，但用户字幕无词时间（`wordsCount=0`），`640 ms` 快说下 Deepgram 两词粘连同包、`ares` 首字滞后 `1241 ms` 越过移手点，且建连慢 `~2.5 s`、驻留扣费；遂坚持单轨 RTC + Deepgram `nova-3` 词时间旁路（中位 `269 ms`）。
- **主机噪声治理**（单点修 VAD vs 整体交互兜底）：同台主机 `-35 ~ -45 dBFS` 噪声下，连续 6 轮前端能量 VAD 补丁仍反复抢麦并误截轻声，遂整组回滚（`629ba2c`）；改为开 `ANS` +「按住空格说」备选 + 服务端越界幻觉拦截（`ac6da7a→044a2b8`），底噪压至 `-64.6 ~ -80.4 dBFS`，实现 **6/6 稳定通过、零抢麦**。
