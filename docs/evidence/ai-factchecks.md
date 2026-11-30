# M0～开发期 AI 纠错一手原稿归档

> 依据 PRD v1.1 FR-09 / TechStack v1.1 §4.2：从 M0 阶段起实时保存「AI 原始错误或误导建议 + 作者核查的一手官方文档链接 + 实测抓包/探针脱敏证据 + 最终修正决定」，供 `recipe.md` 问题 2 直接引用与复查。

## FC-01｜关于「MLLM 模式下调用 `/speak` 语音确认」与「级联模式免额外 TTS Key」的纠错

- **AI 初始建议 / 假设**：
  在规划如何消除后台静音 MLLM 时，AI 建议「保留现有凭据，在执行完成拿到回执后直接调 Agora `POST /agents/{agentId}/speak` 播报语音确认，或者切成级联 ASR 模式免掉 MLLM」。
- **本人核查一手官方文档**：
  1. Agora Conversational AI 官方 [`speak` 接口文档](https://docs.agora.io/en/conversational-ai/rest-api/agent/speak) 明确写明：
     > **`The speak API is not supported when using mllm configuration.`**
     （原因：`/speak` 走级联管道中的独立 `tts` 模块，而开启 `mllm` 会自动关闭级联 `asr` / `llm` / `tts`。）
  2. Agora 官方 [`join` 接口文档](https://docs.agora.io/en/conversational-ai/rest-api/agent/join) 明确写明：非 MLLM 级联模式下 `properties.tts` 为 **`required`**，且必须配置 Microsoft / ElevenLabs / MiniMax / Cartesia / OpenAI / Google Cloud TTS 等第三方流式 TTS 凭据（不像 ASR 有内置 `ares`，TTS 无免额外第三方 Key 的内置兜底）。
- **结合真实凭据边界的修正结论**：
  核查当前服务端真实凭据，仅有 `AGORA_*` 四项、`GEMINI_API_KEY`（AI Studio Key）与 `CODING_AGENT_*`（OpenAI 兼容文本端点），无额外第三方流式 TTS Key。因此既不硬凑无法调用的 `/speak`，也**彻底废除在后台空转一个被静音且输出丢弃的僵尸 Gemini Live MLLM Agent**；改为让 Agora 真实、干净地承担**独立频道 `AccessToken2` 鉴权与浏览器 WebRTC 实时音频连接/电平状态传输**，把词级时间对齐统一交给同源麦克风轨 16kHz 旁路（`gemini-3.5-transcribe`），并在界面以单一权威识别文本和可视化落点回执呈现，彻底杜绝双 VAD / 双字幕打架。

## FC-02｜Claude 凭记忆生成 Gemini Live `/join` 字段层级与弃用参数错误

- **AI 原始错误代码（`scripts/point-speak/probe.mjs` 首版及旧 `copilot-agora.ts`）**：
  Claude 在构造 Agora Conversational AI v2 Gemini Live `POST /join` 请求体时，凭训练记忆写出了顶层 `advanced_features: { enable_mllm: true }`，并将 `transcribe_agent: false`、`transcribe_user: true` 直接放在 `properties.mllm` 对象顶层（见归档 [`agora-join.redacted.json`](./probe-samples/2026-11-30T12-31-24-503Z/agora-join.redacted.json)）。
- **本人核查一手官方文档**：
  核查 Agora 官方 [`Google Gemini Live` 集成文档](https://docs.agora.io/en/conversational-ai/models/mllm/gemini)：
  1. `mllm.enable: true` **已正式取代已弃用的 `advanced_features.enable_mllm`**（文档原话：`Replaces the deprecated advanced_features.enable_mllm`）；
  2. `transcribe_agent` 与 `transcribe_user` 的规范字段位置位于 **`mllm.params`** 内部，而非 `mllm` 顶层；
  3. 当配置 `mllm.turn_detection` 时，外层 `properties.turn_detection` 不再生效。
- **修正结论**：
  已修正探针 `probe.mjs` 中的 `mllm` 字段结构，并在生产方案中移除后台静音 MLLM Agent。

## FC-03｜误将 Agora Client Toolkit 的 `WORD` 模式当作「用户语音词级时间戳」

- **AI 常见误判**：
  看到 Agora `agora-agent-client-toolkit` 文档中存在 `TranscriptHelperMode.WORD`（带 `words[].start_ms`、`duration_ms`），容易误判为可直接拿来做用户「这个……这个……」双指代词级对齐。
- **本人核查一手官方文档**：
  核查 Agora Agent Client Toolkit 官方规范与 [Conversational AI 转录结构说明](https://agoraio.zendesk.com/hc/en-us/articles/43777229474836-What-s-the-structure-of-Conversational-AI-transcription)：
  - `TranscriptHelperMode.WORD` 必须在创建客户端前调用 `AgoraRTC.setParameter('ENABLE_AUDIO_PTS_METADATA', true)`，其本质是利用远端 **Agent 下行 TTS 音频流** 的 PTS 元数据做助手语音卡拉 OK 逐词高亮（`assistant.transcription`）；
  - **`user.transcription` 仅下发整句/增量文本（`text`、`turn_id`、`status`/`is_final`）与包时间戳，不提供用户发声的逐词声学起始偏移**。
- **修正结论**：
  M0 明确排除「仅靠 Agora 用户转录包做半秒级多指代词时间定位」，锁定**路径 II（浏览器本地 16kHz 单声道 PCM16 切片 + `gemini-3.5-transcribe` 词级声学偏移）**。

## FC-04｜`gemini-3.5-transcribe` 时间格式、中文单字切分与 UTF-8 字节下标陷阱

- **常见 AI 代码假设**：
  按 OpenAI Whisper 惯例把词时间戳当作浮点秒数（如 `0.8`），并把 `start_index` / `end_index` 当作 JavaScript 字符串的 UTF-16 下标直接 `transcript.slice(start, end)`。
- **本人核查官方文档与 R1 实测抓包**：
  对照 Google 官方 [`Gemini Audio Transcription` 文档](https://ai.google.dev/gemini-api/docs/transcribe) 与本仓 R1 实测归档 [`probe-report.json`](./probe-samples/2026-11-30T12-31-24-503Z/probe-report.json)：
  1. 词级标注位于 `steps[].content[].annotations[]`（`type: "word_info"`），`start_offset` / `end_offset` 为带 `"s"` 单位的字符串（如 `"0.800s"`），观察量化粒度为 `100 ms`；
  2. 中文按**单字**返回（「这个」被拆成 `"这"` 与 `"个"`，「这里。」被拆成 `"这"` 与 `"里。"`，标点并入前一字）；
  3. `start_index` / `end_index` 实测为 **UTF-8 字节下标**（每个汉字占 3 字节，若直接当 UTF-16 下标切片会从第 1 个汉字起整体错位）。
- **修正结论**：
  在共享契约与 `extractMentions` 中严格按 UTF-8 字节流解码映射为 JavaScript UTF-16 跨度，支持相邻单字「这」+「个」合并并以首字「这」的 `start_offset` 作为指代起始时间（同时避免 24kHz vs 16kHz 词尾边界 ±100ms 差异影响起点定位）。

## FC-05｜重复 `leave` 冲突判定的否定句漏网问题

- **AI 原始代码缺陷**：
  Claude 在 `probe.mjs` 第 3 轮修复中用正则 `/shutting down/i.test(reason)` 判断 Agora 重复 `POST /leave` 返回的 `400 ErrConflict` 是否属于「已在关闭中」。
- **独立审查与离线实证**：
  若上游返回否定原因（如 `"The task is not shutting down."`），宽泛子串匹配会将其误判为幂等成功。对照 R1 真实抓包 [`agora-leave.redacted.json`](./probe-samples/2026-11-30T12-31-24-503Z/agora-leave.redacted.json)（原话为 `"Conflict: The task is already in the process of shutting down."`），已收紧为显式肯定短语匹配并排除否定词，加入 `probe-offline-check.mjs` 回归用例。
