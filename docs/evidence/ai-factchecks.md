# AI 错判原证与一手官方文档核验台账（FC-01 ～ FC-08）

> 本文件汇总开发全周期中「AI 给出的错误建议 / 旧协议代码」与「作者亲查一手官方文档、开源源码及抓包实测」的逐条对照，供 `recipe.md` 第 2 节直接复查。所有外部链接均经 2026-12-02 实测 HTTP 200。

---

## FC-01｜AI 建议在 `mllm` 模式下调用 `/speak` 播报语音确认

- **AI 原稿 / 建议位置**：
  - 提交 [`93cd5b3`](https://github.com/lucas045057-eng/Forma/blob/93cd5b3/docs/point-speak/PRD.md#L96)（`PRD.md` L96、`TechStack.md` L68 / L85 / L348）中，AI 提议在浏览器 `applyEditPlan` 拿到执行回执后，调用 Agora `POST /agents/{agentId}/speak` 播报语音确认，或切换级联模式替代 MLLM。
- **本人核查一手官方文档**：
  1. Agora Conversational AI 官方 [`/speak` 接口文档](https://docs.agora.io/en/api-reference/api-ref/conversational-ai/speak) 明确标注：
     > **`The speak API is not supported when using mllm configuration.`**
     > `Use this endpoint to broadcast a custom message using the TTS module.`
  2. Agora 官方 [`/join` 接口文档](https://docs.agora.io/en/api-reference/api-ref/conversational-ai/join) 与 [OpenAPI 规范](https://docs.agora.io/openapi/conversational-ai/rest-api.en.yaml) 明确写明：
     - 开启 `mllm.enable: true` 会自动关闭级联 `asr` / `llm` / `tts`；
     - 非 MLLM 级联模式下 `properties.tts` 为 **`required`**，没有类似内置 `ares` ASR 的声网自研内置 TTS 引擎，BYOK 模式下必须配置第三方流式 TTS Key；
     - 声网 v2.9+ / v2.14 新增了 [Managed Mode](https://docs.agora.io/en/ai/build/managed-mode)（`credential_mode: "managed"`）可免第三方 TTS Key，但仍不向客户端透传用户逐词声学起音，且为播一句确认常驻按分钟计费的 ConvoAI Agent 并不划算。
- **最终判断与修正**：
  彻底砍掉后台静音空转的 MLLM Agent，不硬凑不可用的 `/speak`；线上仅保留 Agora 无状态独立频道鉴权与单轨麦克风管理，把识别、对齐与执行回执统一收口到浏览器 16 kHz 旁路。

---

## FC-02｜AI 凭旧记忆写出弃用的 MLLM `/join` 字段与错层参数

- **AI 原始错误代码**：
  - 仓库 `master` [`copilot-agora.ts#L76-L101`](https://github.com/lucas045057-eng/Forma/blob/master/apps/server/src/speech/copilot-agora.ts#L76-L101) 与分支提交 [`d7a4ac3`](https://github.com/lucas045057-eng/Forma/blob/d7a4ac3/scripts/point-speak/probe.mjs#L134-L138) 中，AI 写出了顶层 `advanced_features: { enable_mllm: true }`，并把 `transcribe_agent`、`transcribe_user` 放到了 `properties.mllm` 顶层（脱敏抓包见 `docs/evidence/probe-samples/2026-11-30T12-31-24-503Z/agora-join.redacted.json`）。
- **本人核查一手官方文档**：
  - Agora 官方 [Google Gemini Live 集成文档](https://docs.agora.io/en/ai/models/mllm/gemini) 与 [`/join` 参考文档](https://docs.agora.io/en/api-reference/api-ref/conversational-ai/join)：
    1. `mllm.enable` 已正式取代弃用的 `advanced_features.enable_mllm`（原文：`Enables the MLLM module. Replaces the deprecated advanced_features.enable_mllm.`）；
    2. `transcribe_agent` 与 `transcribe_user` 必须放在 **`mllm.params`** 内部，而非 `mllm` 顶层；
    3. 定义 `mllm.turn_detection` 后，外层 `properties.turn_detection` 不再生效（原文：`When mllm.turn_detection is defined, the top-level turn_detection object has no effect.`）。
- **最终判断与修正**：
  修正探针脚本中的 MLLM 字段层级，并在生产链路彻底移除后台 MLLM 接入。

---

## FC-03｜误将 `TranscriptHelperMode.WORD` 与 STT 协议当作“用户语音词级时间戳”

- **AI 常见误判**：
  看到 Agora `agent-client-toolkit-ts` 存在 `TranscriptHelperMode.WORD`（带 `words[].start_ms`），以及老版本 STT 协议里曾有 `Word.start_ms`，顺手建议直接拿来做用户「这个……这个……」双指代词级时间对齐。
- **本人核查一手协议与开源源码**：
  1. **STT v7 官方协议**（[Parse Transcription Data](https://docs.agora.io/en/realtime-media/speech-to-text/build/process-transcription-data/parse-data)）：`SttMessage.proto` 中 `message Word` 已将原 `start_ms` / `duration_ms` / `confidence` 废弃为 **`reserved 2, 3, 5;`**（对比旧版样本仓 [`Agora-RTT-Demo/SttMessage.proto`](https://github.com/AgoraIO-Community/Agora-RTT-Demo/blob/main/web/src/protobuf/SttMessage.proto)），仅保留 `text = 1` 和 `is_final = 4`。
  2. **官方客户端源码**（[`agent-client-toolkit-ts/src/rendering/sub-render.ts#L736-L739`](https://github.com/AgoraIO-Conversational-AI/agent-client-toolkit-ts/blob/4bd25ab2799ddaa0e1a6f484a7fbcd37f56ab815/src/rendering/sub-render.ts#L736-L739) 与 [`sub-render-queue.ts#L147-L172`](https://github.com/AgoraIO-Conversational-AI/agent-client-toolkit-ts/blob/4bd25ab2799ddaa0e1a6f484a7fbcd37f56ab815/src/rendering/sub-render-queue.ts#L147-L172)，`v2.11.0`）：
     - `TranscriptHelperMode.WORD` 依赖 `AgoraRTC.setParameter('ENABLE_AUDIO_PTS', true)`（`v2.11.0` 由旧名 `ENABLE_AUDIO_PTS_METADATA` 更名），只对远端 **Agent 下行 TTS 音频**做逐词卡拉 OK 高亮；
     - 所有用户消息（`isUserMessage`）无条件进入 `handleTextMessage()`，全程忽略 `message.words`，直接写入整句 `text`。
  3. **官方转录消息结构**（[Zendesk #43777229474836](https://agoraio.zendesk.com/hc/en-us/articles/43777229474836-What-s-the-structure-of-Conversational-AI-transcription)）：`user.transcription` 线缆 JSON 不包含 `words[]` 数组，仅 `assistant.transcription` 携带 `words[]`。
- **最终判断与修正**：
  在写业务代码前即排除“靠 Agora 用户转录做半秒多指代对齐”，锁定浏览器本地 16 kHz 重采样 + 独立词时间旁路方案。

---

## FC-04｜`gemini-3.5-transcribe` 时间格式、中文单字切分与 UTF-8 字节下标陷阱

- **AI 代码假设**：
  按 Whisper 经验把词偏移当浮点秒数，并直接把 `start_index` / `end_index` 当作 JavaScript UTF-16 字符下标调用 `transcript.slice()`。
- **本人核查官方文档与 M0 抓包**：
  对照 [Gemini Audio Transcription 文档](https://ai.google.dev/gemini-api/docs/transcribe) 与 `probe.mjs` 归档抓包（`capability-probe.md`）：
  1. `start_offset` / `end_offset` 是带 `"s"` 单位的字符串（如 `"0.800s"`），观察步进 `100 ms`；
  2. 中文按单字切分（「这个」拆为 `"这"` + `"个"`）；
  3. `start_index` / `end_index` 实测为 **UTF-8 字节下标**（每个汉字占 3 字节，直接当 UTF-16 下标切片从首字起整体错位）。
- **最终判断与修正**：
  在 `packages/shared/src/point-speak/mentions.ts` 中建立 UTF-8 字节到 UTF-16 下标的精确映射表，支持单字合并与多字合词按比例插值扩窗（后期切 Deepgram `nova-3` 后同样严格对齐该字节跨度契约，并实测确认中文 `80 ms` 步进）。

---

## FC-05｜重复 `leave` 冲突判定的否定句漏网

- **AI 原始缺陷**：
  探针脚本曾用 `/shutting down/i.test(reason)` 判断重复 `POST /leave` 返回 `400 ErrConflict` 是否属于幂等关闭。
- **独立审查与离线复现**：
  宽泛子串匹配会把 `"The task is not shutting down."` 这类否定句误判为已结束。对照真实抓包原文 `"Conflict: The task is already in the process of shutting down."`，收紧为显式肯定短语并排除否定词，固化进 `probe-offline-check.mjs` 回归用例。

---

## FC-06｜未采纳 AI 的复杂主机噪声 VAD 状态机，改用整体交互兜底

- **AI 连续方案（已回滚）**：
  真人实测遇到 `-35 ~ -45 dBFS` 持续主机噪音频繁抢麦，并让 ASR 返回词起始时间超出录音总长的幻觉词。AI 连续 6 个提交（`0b06cd60` → `9cd6efd0`）在前端能量 VAD 里手写基频自相关、周期性检测与 10 秒稳态底噪学习状态机，实测依然反复抢麦且引入误截轻声副作用。
- **实测证据与最终判断**：
  果断在 [`629ba2c`](https://github.com/lucas045057-eng/Forma/commit/629ba2c) 整组回滚 6 个提交，在 [`ac6da7a`](https://github.com/lucas045057-eng/Forma/commit/ac6da7a) → [`044a2b8`](https://github.com/lucas045057-eng/Forma/commit/044a2b8) 中只保留两处真正有效且无副作用的修正：
  1. 开启 WebRTC `ANS` 降噪 + 新增「按住空格说」作为嘈杂环境备选（左手按住空格、右手移鼠标，松开按真实松手帧封口）；
  2. 独立保留服务端对 `startOffsetMs >= clipMs + quantumMs` 越界幻觉词与空转写的拦截（`server/point-speak/align.ts`）。
  实测 5 轮 PTT 录音底噪降至 **`-64.6 ~ -80.4 dBFS`**，5/5 稳定通过且零抢麦。

---

## FC-07｜AI 推荐「RTM 增量包减 VAD 延迟」流式对齐与 Managed Mode 混合方案（实测后未采纳）

- **我的追问**（截图 [`agora-deep-research-prompt.jpg`](./AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/agora-deep-research-prompt.jpg)）：
  > 我想更深一步地去研究，有没有什么方法能够用声网同时也能解决这个时间问题，用 deep-research 搜索相关知识寻找解决方案
- **AI 原话建议**（截图 [`ai-managed-mode-suggestion.jpg`](./AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/ai-managed-mode-suggestion.jpg)）：AI 先确认声网全线拿不到用户词级时间，随后给出两条路：
  > **纯声网流式方案**：用 RTM `user.transcription` 的实时增量包首现时刻减去本地 VAD 实测延迟做对齐……但在 0.5 秒快说中文时受 150–300ms 增量抖动影响大；
  >
  > **最稳混合方案（推荐）**：声网 Managed Mode 真实负责说话中 <300ms 实时字幕 + 改完后调 `ai.speak()` / `/speak` 真人声播报执行结果或澄清追问……而精确的 0.5 秒词时间对齐依然保留你已跑通的 16kHz + `gemini-3.5-transcribe` 旁路！

  其中「v2.14 Managed Mode 免第三方 TTS Key 即可跑级联」一条经 [Managed Mode 官方文档](https://docs.agora.io/en/ai/build/managed-mode) 核实属实，已写入 FC-01。
- **本人核验（不盲目采纳，先建隔离工作树实测）**：基于 `044a2b8c` 另建本地隔离工作树（业务代码不入库），只用 `AGORA_APP_ID` + `AGORA_APP_CERTIFICATE` 跑通 3 种 Managed Mode 组合，并在 Chromium 注入真机 WAV 做端到端抓包（脱敏原始记录 [`managed-mode-live-bench.json`](./managed-mode-live-bench.json)）：
  1. **用户字幕仍无词时间**：3 轮共 30 个 `user.transcription` 包全部 `wordsCount=0`；
  2. **增量包远晚于移手点**：`ares` 首字「这」在 `5281 ms` 才到，比第 1 个「这个」开口（`4040 ms`）滞后 `+1241 ms`，而指针早在 `4398 ms` 已移到 `card-02`；`deepgram` 把相隔 `640 ms` 的两个「这个」放在 `6025 ms` 同一个包里首次出现。滞后量是秒级而非 AI 估计的 150–300 ms，「<300ms 实时字幕」也未兑现，减去任何固定 VAD 延迟都分不开两个目标；
  3. **混合方案的代价**：每次开麦多等 `2.43–2.52 s` 云端 Agent 入会，前端多 `1.41 MB` 的 `agora-rtm` 包，Agent 按分钟驻留计费。
- **最终判断**：两条建议都不并入线上版，坚持「单轨 RTC + 16 kHz 词时间旁路」；完整对照见 [`comparisons.md`](./comparisons.md) 对比 2。

---

## FC-08｜真机「说了没变化」：AI 从导出 JSON 定位本地 VAD 拦腰截断（核实后采纳）

- **现场**（截图 [`vad-cutoff-debug.png`](./AI%E5%AF%B9%E8%AF%9D%E6%88%AA%E5%9B%BE/vad-cutoff-debug.png)）：单测与 E2E 全绿，真机说完却没有任何变化。我把 `turn-3 / turn-5 / turn-11` 三份导出 JSON 交给 AI，它解析 16 kHz 音频帧电平后判断：
  > 对齐算法和服务端其实都是好的……真正的原因是本地 VAD 把你的话拦腰切断了！
- **本人核验**：按导出数据核对，麦克风未开 AGC 时底噪 `-67 ~ -75 dBFS`，正常说话峰值仅 `-41 ~ -43 dBFS`，轻声字落到 `-51 ~ -55 dBFS`，低于当时 `-50 dBFS` 的 VAD 门限；`600 ms`「静音」后就把「这个改成红色，这个改成蓝色」封口在「这个改」，后半句根本没送去识别。AI 的判断成立。
- **最终修正**：[`0503f50e`](https://github.com/lucas045057-eng/Forma/commit/0503f50e) 开启麦克风 AGC，VAD 门限放宽到 `-60 dBFS`、封口静音延长到 `1000 ms`，并让回执直接引用听到的原话（「听到了：『这个改』」），以后一眼就能看出是否被截断。
