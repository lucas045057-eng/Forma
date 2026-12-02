# Forma「边说边指」实现笔记

**在线试用**：<https://forma-point-speak.vercel.app>（免登录，桌面 Chrome/Edge）  
**最短试用**：点「开始」，边指 **A→B** 边说「把这个改成红色，这个改成蓝色」，停顿 1 s 或按 `Enter` 提交；环境吵时切「按住空格说」。「诊断」可导出 JSON。

---

## 1. 怎样实现？

**工作流**：两个模型读源码各写 `PRD`/`TechStack`，第三个模型裁定基线；写业务代码前先跑 [`probe.mjs`](scripts/point-speak/probe.mjs) 锁定时间来源；开发中一个模型实现并写测试，另一个独立复审。

**核心思路**：旧版「先点再说」只传一个元素，接不住一句话里的多个「这个」。我不用网络到达时刻，而是把**录音里每个词的起音**和**鼠标轨迹**统一换算到 `performance.now()` 时间轴，按时间对号入座：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/point-speak/forma-point-speak-dataflow-dark.svg" />
  <img alt="Forma「边说边指」端到端数据流" src="./docs/point-speak/forma-point-speak-dataflow.svg" />
</picture>

1. **同源采集（图 01–02）**：[`sessions.ts`](server/point-speak/routes/sessions.ts) 签发独立频道与短期令牌，[`agora-transport.ts`](apps/studio/src/point-speak/agora-transport.ts) 经声网 RTC 开单轨麦克风并送入本地采集，不挂后台 Agent；[`pointer-tracker.ts`](apps/studio/src/point-speak/pointer-tracker.ts) 记录鼠标轨迹，[`clock-map.ts`](apps/studio/src/point-speak/audio/clock-map.ts) 把采样帧线性拟合到页面时钟，真机误差 3.8–23 ms。
2. **切片取词时间（图 03）**：封口后浏览器以零延迟加窗 sinc 重采样到 16 kHz（[`resample-16k.ts`](apps/studio/src/point-speak/audio/resample-16k.ts)，预计算多相系数后 5 s 音频 187→7 ms），[`timing-provider.ts`](server/point-speak/timing-provider.ts) 调 Deepgram 取逐词起音，[`align.ts`](server/point-speak/align.ts) 拦掉起音超出录音长度的幻觉词。
3. **对号入座（图 04）**：[`mentions.ts`](packages/shared/src/point-speak/mentions.ts) 找出「这个、这块、这边」等指代并换算到页面时钟，[`resolver.ts`](packages/shared/src/point-speak/resolver.ts) 回查当时轨迹：「把这个改成红色把这个改成蓝色」里两个「这个」在 1.20 s 与 2.72 s，鼠标分别在 **A**、**B**，各绑各的；开口时刚离开元素，则回看 1.5 s 内的主停留，并滤掉不足 80 ms 的擦边。
4. **原子执行或澄清（图 05）**：规则解析不调模型，[`apply.ts`](packages/shared/src/point-speak/apply.ts) 一次生效、可整轮撤销；证据冲突就停在 [`ClarifyBar.tsx`](apps/studio/src/point-speak/ClarifyBar.tsx) 让用户点选，不重录、不重转写。

**新增代码与复现**（[`vercel.json`](vercel.json) 独立部署，变量见 [`env.ts`](server/point-speak/env.ts)）：

```text
packages/shared/src/point-speak/   共享纯函数（mentions / resolver / apply）
apps/studio/src/point-speak/       前端采集、时钟映射与澄清条 UI（入口 point-speak.html）
server/point-speak/                无状态 API 与词时间转写（入口 align.ts）
scripts/point-speak/ & tests/      构建、探针、离线回放与 Playwright E2E
```

```dotenv
APP_ORIGIN=http://127.0.0.1:3101   # 必填；线上填生产域名（如 https://forma-point-speak.vercel.app），否则接口返回 503 NOT_CONFIGURED
AGORA_APP_ID=...
AGORA_APP_CERTIFICATE=...
SESSION_SIGNING_SECRET=...
TIMING_PROVIDER=deepgram           # 或 gemini（配 GEMINI_API_KEY）
DEEPGRAM_API_KEY=...
# 可选：规则未命中时的 LLM 意图兜底
#   INTENT_PROVIDER=gemini + GEMINI_API_KEY + INTENT_MODEL
#   或 OpenAI 兼容接口 INTENT_API_BASE_URL / INTENT_API_KEY / INTENT_MODEL（未配置时回退 CODING_AGENT_*）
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

最关键的一次核查，是**能否直接从声网拿到用户词时间**。AI 起初说开 `TranscriptHelperMode.WORD` 即可；我翻了 [`SttMessage.proto`](https://docs.agora.io/en/realtime-media/speech-to-text/build/process-transcription-data/parse-data) 和 [`sub-render.ts`](https://github.com/AgoraIO-Conversational-AI/agent-client-toolkit-ts/blob/4bd25ab2799ddaa0e1a6f484a7fbcd37f56ab815/src/rendering/sub-render.ts#L736-L739)，发现它只给助手播报做逐字高亮，用户转写没有词时间。我追问（[截图](docs/evidence/AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/agora-deep-research-prompt.jpg)）：

> 有没有什么方法能够用声网同时也能解决这个时间问题……

AI 给了两条路（[截图](docs/evidence/AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/ai-managed-mode-suggestion.jpg)）：

> 用 RTM `user.transcription` 的实时增量包首现时刻减去本地 VAD 实测延迟做对齐……
>
> 最稳混合方案（推荐）：声网 Managed Mode 真实负责说话中 <300ms 实时字幕 + 改完后调……`/speak` 真人声播报……词时间对齐依然保留你已跑通的 16kHz……旁路

我没有照做，而是另建隔离工作树实测（[`managed-mode-live-bench.json`](docs/evidence/managed-mode-live-bench.json)）：30 个用户字幕包 `wordsCount` 全为 0；`ares` 首字比开口晚 1241 ms，鼠标早已移走；混合方案每次开麦多等约 2.5 s 入会，前端多 1.41 MB RTM SDK，且按分钟驻留计费。于是坚持单轨 RTC 加 16 kHz 词时间旁路（核验见 [`ai-factchecks.md`](docs/evidence/ai-factchecks.md)）。

真机还踩了两个坑：一是**测试全绿不等于能用**，裸麦峰值仅 -42 dBFS，VAD 静音 0.6 s 就封口，把话切成「这个改」；AI 从导出 JSON 的电平定位到截断（[截图](docs/evidence/AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/vad-cutoff-debug.png)），核实后开增益、放宽门限修复。二是主机噪声让自动听写反复误触发，能量 VAD 改了 6 版越改越乱，最终整体回滚，改用浏览器降噪、「按住空格说」加服务端幻觉拦截。复审也是第 3 轮起开始在补丁上挑刺，于是硬限两轮（[截图](docs/evidence/AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/codex%E5%A4%8D%E5%AE%A1%E5%88%A4%E5%86%B3.png)）。

---

## 3. 怎样验证？

**工程底线**：32 次独立 AI 复审查出 126 个问题（见 [`codex-review-findings.md`](docs/evidence/codex-review-findings.md)）；`pnpm check:point-speak` 跑类型、单测、凭据扫描与 E2E（[`verification-summary.md`](docs/evidence/verification-summary.md)）。

**真人实测**：每轮开口前先写预期，共 **12 轮**（按住空格 6 轮、自动听写 6 轮，见 [`live-trials-report.md`](docs/evidence/live-trials-report.md)、[`trials.csv`](docs/evidence/trials.csv)）。按住空格五场景：A→B 双改色命中且 C 不动；A→留白移动命中；D→E 快说「这个红这个蓝」，隔 640 ms 仍各中各的；离开 B 301 ms 后开口，回看命中 B；扫过 B→A→C 弹出澄清。补录的三卡片快扫 `ptt-sc05-3cards-turn-1` 触发完整三元素澄清 [E, D, F]。

**如实保留的失手**：`auto-sc03-turn-5` 两个「这个」隔 800 ms，略超半秒目标；`auto-sc04-attempt1-turn-23` 开口 285 ms 后才离开 A，成了边指边说，没测到回看，已另补两轮。误差分两笔账：按住空格时模型起音偏早 110–160 ms，人手比开口早 155–1764 ms。

---

## 4. 怎样比较？

**判断依据**：编辑时改错一次比停下来问一次更伤体验，因此按**零静默误改 > 容忍先指后说 > 冲突免重录 > 抗噪与低延迟**取舍（见 [`comparisons.md`](docs/evidence/comparisons.md)）。

- **指代对齐**（`instant` 只看开口瞬间 vs `bounded-lookback` 有界回看加澄清）：[`replay.mjs`](scripts/point-speak/replay.mjs) 对 11 轮主测同条件回放（[`comparison.csv`](docs/evidence/comparison.csv)）。头号样本 `ptt-sc05-3cards-turn-1`：匀速扫过 D→E→F 时，`instant` 把中间卡片 E **静默改红**，`bounded-lookback` 因三卡停留相当而请用户确认。`instant` 另有 4 轮先指后说或缝隙扫过直接未命中；`bounded-lookback` 8 轮命中、3 轮澄清，**11/11 零静默误改、零失手**。
- **语音架构**（Managed Mode vs 单轨 RTC 加预录词时间）：前者免密钥、能播报，但无用户词时间、首字滞后超 1 s，还多入会等待与计费；Deepgram 旁路转写中位 269 ms。
- **噪声治理**（继续修 VAD vs 交互兜底）：同一噪声下 6 版 VAD 补丁仍误触发、误截轻声；改用降噪加按住空格后，6 轮全部按预期完成。
