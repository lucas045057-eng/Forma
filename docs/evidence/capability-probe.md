# M0 能力探测报告

> 探测日期：2026-11-30 · 命令：`pnpm probe:point-speak -- --env <服务端 .env> --out docs/evidence/probe-samples --tts-model gemini-3.8-flash-lite-tts --repeat 2`
> 原始脱敏结果：[`probe-samples/probe-report.json`](./probe-samples/probe-report.json) 及同目录样例。凭据只按变量名读取；样例目录已扫描，不含任何密钥值。
> 证据模式：本报告中的音频全部为 **`synthetic`**（Gemini TTS 合成并按已知位置拼接），不能替代真人录音。

## 1. 结论（已验证 / 未知分列）

| 问题（TechStack §4） | 已验证 | 未知 / 待验证 |
|---|---|---|
| Agora 服务与账号能力 | 声网国际版 Conversational AI Engine v2：本地签发 AccessToken2（`007` 前缀）；`GET /agents` HTTP 200（约 0.3 s）；以试用配置（无欢迎语、`transcribe_agent:false`、`output_modalities:["text"]`、`transcribe_user:true`、`idle_timeout:120`）`POST /join` HTTP 200，返回 `agent_id/create_ts/status`；`leave` HTTP 200，重复 `leave` HTTP **400**（不是 404，服务端须按幂等处理） | 用户转录经 RTC `stream-message`（`data_channel:"datastream"`，protocol v2）下发，纯 Node 探针无法入房取得。字段、partial/final、时间语义在 **T04b 浏览器实测**后回填本节 |
| 原始用户转录字段 | — | 同上；在得到实测样本前不使用 Agora 转录时间做绑定 |
| 词时间接口 | Gemini Interactions API `POST /v1beta/interactions`，模型 `models/gemini-3.5-transcribe`，`transcription_config.mode = {type:"verbatim", timestamp_granularities:["word"]}`，`language_codes:["cmn-Hans-CN"]`，音频以 `{type:"audio", data:<base64>, mime_type:"audio/wav"}` **内联单次请求**（不经 Files 上传） | 文档称开启词时间「可能降低识别准确率」，真人中文短句准确率未测 |
| 单位与切分 | `steps[].content[].annotations[]` 中 `type:"word_info"`；`start_offset/end_offset` 为 `"0.800s"` 形式的秒字符串；中文**逐字**返回（「这」「个」分开，需组合为「这个」）；标点并入前一字（如 `色，`）；`start_index/end_index` 是 **UTF-8 字节下标**（每个汉字 3 字节），必须换算为 UTF-16 下标 | 粤语、口音、语速过快时的切分 |
| 时间精度 | 所有偏移都是 **100 ms 整数倍**（量化步长 100 ms）；同一音频 24 kHz 与 16 kHz、重复请求结果一致 | 量化方式（取整/截断）未由文档说明；真人发声起点误差须人工标注后测量 |
| 声学时间原点 | 偏移相对**上传音频起点**：在 800 ms 静音后放置的第一个「这」三次运行均为 `0.800s` 或 `0.900s` | 与浏览器页面时钟的映射由 T04a 时钟映射承担，属另一误差项 |
| 请求耗时 | 词时间：2.9–3.7 s / 次（约 4.4 s 音频，6 次）；意图：见 §3 | 线上 Vercel 区域到 Google 的网络耗时 |

## 2. 合成录音偏移对照（synthetic，非定位误差结论）

拼接方式：800 ms 静音 + 「这个改成红色」（去首尾静音）+ 500 ms 间隔 + 「这个改成蓝色」+ 400 ms 静音。参考值是拼接时的有声起点（10 ms RMS 门限），不是人工标注。

| 运行 | 第一个「这」参考 / 返回 | 第二个「这」参考 / 返回 | 返回 − 参考 |
|---|---|---|---|
| 运行 A（3 次重复，24k 与 16k） | 800 / 800 ms | 2360 / 2300 ms | 0, −60 ms |
| 运行 B（24k 与 16k） | 800 / 900 ms | 2710 / 2700 ms | +100, −10 ms |
| 运行 C（入库样例，2 次重复） | 800 / 800 ms | 2850 / 2900 ms | 0, +50 ms |

观察：差值落在约 ±100 ms 内，与 100 ms 量化一致；TTS 每次合成的起音形态不同，故各运行参考值不同。两个「这个」间隔 500 ms 的停顿未被合并，均被分别切出。这只说明 provider 能区分合成样本中的两次指代，**不是** SC-03 真人结论。

## 3. 意图解析候选

同一提示（两个 ENTITY 指代 → 两条 `set_background`），结构化 JSON 输出：

| 候选 | 结果 | 耗时 |
|---|---|---|
| `gemini-3.8-flash`（同 Key） | 3 次运行均 **失败**：HTTP 503「high demand」或 30 s 超时 | — |
| `gemini-3.5-flash`（同 Key） | 2/3 次运行成功，常需重试 | 9.9–19.2 s |
| `gemini-3.1-flash-lite`（同 Key） | 3/3 次运行成功，输出正确 | 1.7–4.6 s（偶需 1 次重试） |
| OpenAI 兼容端点（已配置的编码模型） | 3/3 成功，输出正确 | 5.6–7.3 s |

## 4. 冻结决定（configVersion `v1`）

- **时间 provider**：`gemini` / `gemini-3.5-transcribe`，内联 WAV，`verbatim + word`，`cmn-Hans-CN`。上传按 16 kHz 单声道 PCM16（16k 与原采样率结果一致，体积更小；重采样在浏览器实际执行并记录方法）。
- **意图模型**：`gemini-3.1-flash-lite`（同 Key，最快且稳定）。线上只保留这一条路径；`gemini-3.8-flash` 当前不可用，OpenAI 兼容端点仅作记录过的替代候选，不同时上线。
- **Agora**：仅承担实时连接与用户转录；MLLM 以 text-only、无欢迎语加入；客户端不播放远端音轨。`leave` 的 400/404 视为已结束。
- **偏移换算**：`start_index/end_index` 按 UTF-8 字节解码到 UTF-16 跨度；无法唯一还原时标记 `missing`，不补齐。

## 5. 未完成项

1. Agora v2 用户转录原始包（T04b 浏览器实测后回填）。
2. 真人中文录音（含已知停顿）的词起始人工标注与误差：需作者录音，最终验收阶段完成。
3. `idle_timeout` 的实际语义（离开频道后远端清理时间）：T05/T08 实测。
