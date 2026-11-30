# M0 能力探测报告（对齐 PRD / TechStack v1.1）

> 探测日期：2026-11-30。命令：`pnpm probe:point-speak -- --env <服务端 .env> [--only agora|timing|intent] [--compare-intent] [--skip-agora-join] [--tts-model gemini-3.8-flash-lite-tts] [--repeat 3]`。
> 每次运行写入独立目录，本报告**只引用下列已归档真实运行**（不篡改已归档 JSON）：
>
> | 运行 | 内容 |
> |---|---|
> | [`2026-11-30T12-31-24-503Z`](./probe-samples/2026-11-30T12-31-24-503Z/probe-report.json)（R1） | Agora 连通/Token/REST + 词时间（3 次重复 × 24 kHz / 16 kHz）+ 意图候选对比 |
> | [`2026-11-30T12-38-14-074Z`](./probe-samples/2026-11-30T12-38-14-074Z/probe-report.json)（R2） | 意图候选复测 |
> | [`2026-11-30T12-39-42-151Z`](./probe-samples/2026-11-30T12-39-42-151Z/probe-report.json)（R3） | 意图候选复测 |
> | [`2026-11-30T12-57-52-596Z`](./probe-samples/2026-11-30T12-57-52-596Z/probe-report.json)（R4） | 意图候选复测（记录兼容端点身份与变量族） |
>
> **安全与离线回归**：凭据仅按变量名读取；报错分支只显示选项名/变量名与允许枚举值，绝不回显原始未知参数值或密钥；所有字符串值与对象属性名在截断、打印、写盘前逐层脱敏。R1–R4 共 46 个归档文件经全量敏感值、JSON 转义形式及 Basic 串扫描命中为 **0**。离线回归 `pnpm test:probe:point-speak` **15/15 通过**（覆盖参数错误零密钥回显、属性名/转义脱敏、`--only=agora` 凭据完整性、`leave` 否定原因拒绝与肯定关闭原因放行）。
> **证据模式**：本报告中的音频测试为 **`synthetic`**（TTS 合成按精确采样点拼接），仅用于工程接口与偏移契约核验，不冒充真人测试结论。

## 0. 凭据边界盘点（TechStack v1.1 §4.1）

核查服务端环境实际提供的可用凭据（仅列变量族与能力，不含任何敏感值）：

1. **Agora 实时通信与 ConvoAI v2 凭据**：`AGORA_APP_ID`、`AGORA_APP_CERTIFICATE`、`AGORA_CUSTOMER_ID`、`AGORA_CUSTOMER_SECRET`（国际版 REST `api.agora.io` 连通，本地可签发 `007` 前缀 `AccessToken2`）。
2. **Google Gemini API Key**：存放在 `VOICE_COPILOT_MLLM_API_KEY`（可同源复用为 `GEMINI_API_KEY`，无需额外申请第二把 Google Key），实测可调用 `models/gemini-3.5-transcribe`（Interactions API 词级时间戳）。
3. **OpenAI 兼容文本端点**：`CODING_AGENT_BASE_URL`（`https://xfastapi.ai/v1`）、`CODING_AGENT_API_KEY`、`CODING_AGENT_MODEL`（`gpt-6.1-sol`），实测结构化 JSON 意图输出稳定。
4. **未提供的凭据边界**：无 Microsoft / ElevenLabs / Cartesia / MiniMax 等第三方流式级联 TTS 专有 Key。结合官方 [`join.md`](https://docs.agora.io/en/conversational-ai/rest-api/agent/join)（级联模式 `tts` 必填）与 [`speak.md`](https://docs.agora.io/en/conversational-ai/rest-api/agent/speak)（`mllm` 模式不支持 `/speak`），不强凑不可用的级联 `/speak`（详见 [`ai-factchecks.md`](./ai-factchecks.md) FC-01）。

## 1. 六个必答问题（TechStack v1.1 §4.2）：已验证 / 待浏览器早测项

| 问题 | 已验证事实（官方文档 + R1–R4 实测） | 待浏览器/真人阶段补齐 |
|---|---|---|
| ① 服务、权限与主链路条件 | Agora 国际版 RTC + ConvoAI v2 可用；单一 Gemini Key 可直接调用 `gemini-3.5-transcribe`；无需强绑三套独立未知模型服务 | — |
| ② Agora 用户转录字段与词时间可行性 | 对照官方 Toolkit 规范与 [S3]：`TranscriptHelperMode.WORD`（`words[].start_ms` + PTS）仅针对远端 **Agent TTS 下行音频**做卡拉 OK 高亮；`user.transcription` 只含整句/增量文本与消息状态，**不含用户语音词级声学偏移**（见 [`ai-factchecks.md`](./ai-factchecks.md) FC-03） | — |
| ③ 单位、时钟原点与 `leave` 幂等规则 | `gemini-3.5-transcribe` 的 `start_offset/end_offset` 为秒字符串（如 `"0.800s"`），严格相对**上传 WAV 起点**；Agora `leave` 首次返回 200，重复调用返回 HTTP 400 `ErrConflict`（`reason: "Conflict: The task is already in the process of shutting down."`） | — |
| ④ 词时间接口与中文切分契约 | `POST /v1beta/interactions`（`models/gemini-3.5-transcribe`，`verbatim + word`，`cmn-Hans-CN`，内联 16kHz base64 WAV）中文**按单字切分**（「这」「个」分拆，「这里。」拆为「这」「里。」）；`start_index/end_index` 实测为 **UTF-8 字节下标**（6/6 次转录逐字字节解码精确还原原文且单调无重叠） | 真人中文口音、连读与快说切分在 M4 实测 |
| ⑤ 声学偏移与采样率验证 | 800 ms 前导静音后的首字在 6/6 次转录中均精确返回 `0.800s`；16 kHz 单声道 PCM16 与 24 kHz 原生采样率在所有指代首字「这」的**起始偏移上 100% 一致**，体积缩小 1/3 | T03 已实测（synthetic，[browser-audio-check.md](./browser-audio-check.md)）：4 次运行映射不确定度 9.8–11.2 ms，斜率偏差约 4.5×10⁻⁵ 以内；`captureOffsetMs` 未测，由实现固定为 `null`（运行 JSON 未导出该字段） |
| ⑥ 耗时、音轨共享与 VAD 风险 | 7.25 s 合成音频单次词时间转写耗时 `2939–3737 ms`（观察量化粒度 `100 ms`） | T03 已实测（synthetic，[browser-audio-check.md](./browser-audio-check.md)）：共享轨道 4/4 正常加入、发布与释放，仅 1 次 `getUserMedia`，起播后无全零块；句间 500 ms 停顿未被 600 ms VAD 切开；2/4 次在起播静音段出现一次帧跳变并被识别为新 epoch，语音期间无跳变。真人停顿表现待最终验收 |

## 2. 合成录音偏移与 16kHz 重采样对照（R1，`synthetic`）

拼接结构：800 ms 静音 + 「这个改成红色」 + 500 ms + 「这个改成蓝色」 + 500 ms + 「把这个挪到这里」 + 400 ms。参考值为合成拼接的首个有声采样位置（非人工真人标注）：

| 句子 | 拼接有声起点 | 返回首字与起点 | 差值 |
|---|---|---|---|
| 这个改成红色 | 800 ms | 「这」800 ms | 0 ms |
| 这个改成蓝色 | 2990 ms | 「这」3000 ms | +10 ms |
| 把这个挪到这里 | 5140 ms | 「把」5100 ms | −40 ms |

24 kHz 与 16 kHz 各重复 3 次：**所有指代词首字「这」的 `start_offset` 在两种采样率下完全一致**；仅 4 处词尾/后字边界相差 100 ms（详见 R1 `timing.rate-compare-r*`）。因此对齐绑定严格只取指代首字的 `start_offset`，前端统一强制真实重采样为 **16 kHz 单声道 PCM16 WAV**。

## 3. 意图解析延迟与稳定性对比（R1–R4，每候选 8 用例）

| 候选路径 | 成功率 | 含重试总耗时 | 评估结论 |
|---|---|---|---|
| **确定性中文指代语法规则**（v1.1 首选主路径） | 覆盖全部标准改色/移动句式 | **`< 1 ms`（零网络调用）** | 消除串行 LLM 2–6 秒额外等待，也不依赖额外模型配额 |
| OpenAI 兼容端点兜底（`gpt-6.1-sol`） | 8/8（全部首次成功） | `2000–6038 ms` | 稳定，选作超出规则句式时的轻量兜底 |
| `gemini-3.1-flash-lite` | 8/8（2 例首次 503 重试） | `1.0–27.2 s` | 当日存在容量抖动，留作备选记录 |
| `gemini-3.5-flash` / `gemini-3.8-flash` | 5/8 与 0/8 | 多次 503/429/超时 | 不采用 |

## 4. M0 二选一主链路锁定结论（`configVersion: v1`）

1. **主链路锁定为「路径 II：本地 16kHz 音频 + 词时间旁路（`local-16k-sidecar`）」**：因 Agora 用户侧转录不提供逐词声学起始偏移，无法支撑单句半秒双「这个」等指代级时间区分。
2. **彻底消灭“静音僵尸 MLLM Agent”，明确 Agora 真实职责**：
   - 线上会话**不再在后台启动被静音且输出丢弃的 Gemini Live MLLM Agent**（既避免空耗 Gemini Live 配额，也彻底根除屏幕上 Agora 自由字幕与旁路对齐转写两套 VAD / 两套文本打架）；
   - Agora 在本系统中真实承担：**服务端独立访客频道签发短期 `AccessToken2`（`007`）+ 浏览器 `AgoraRTC` 建立真实 WebRTC 音频上行连接、实时连接状态与麦克风轨道管理**。
3. **词时间与重采样契约**：前端从共享麦克风轨道采集音频后，经真实抗混叠重采样编码为 **16 kHz 单声道 PCM16 WAV**，单次内联调用 `gemini-3.5-transcribe`（`verbatim + word`）；`start_index/end_index` 按 UTF-8 字节解码还原为 UTF-16 跨度，取指代首字 `start_offset`。
4. **低延迟意图解析**：采用 `INTENT_PROVIDER=rule-with-llm-fallback`——标准受限句式由共享确定性中文规则在 `< 5 ms` 内直接编译为 `StructuredIntent`；仅在非标口语表达时回退至已验证的兼容端点（或同源轻量模型）并做严格 schema 校验。
