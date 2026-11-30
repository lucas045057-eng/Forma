# M0 能力探测报告

> 探测日期：2026-11-30。命令：`pnpm probe:point-speak -- --env <服务端 .env> [--only agora|timing|intent] [--compare-intent] [--tts-model gemini-3.8-flash-lite-tts] [--repeat 3]`（未设 `INTENT_PROVIDER` 时比较全部意图候选）。
> 每次运行写入独立目录，本报告**只引用下列已归档运行**（更早的调试运行因脚本缺陷已作废，不计入任何数字）：
>
> | 运行 | 内容 |
> |---|---|
> | [`2026-11-30T12-31-24-503Z`](./probe-samples/2026-11-30T12-31-24-503Z/probe-report.json)（下称 R1） | Agora 全项 + 词时间（3 次重复 × 24 kHz/16 kHz）+ 意图 |
> | [`2026-11-30T12-38-14-074Z`](./probe-samples/2026-11-30T12-38-14-074Z/probe-report.json)（R2） | 仅意图 |
> | [`2026-11-30T12-39-42-151Z`](./probe-samples/2026-11-30T12-39-42-151Z/probe-report.json)（R3） | 仅意图 |
> | [`2026-11-30T12-57-52-596Z`](./probe-samples/2026-11-30T12-57-52-596Z/probe-report.json)（R4） | 仅意图，修订后的探针；首次记录兼容端点身份与变量族 |
>
> 凭据只按变量名读取；所有字符串值与属性名在序列化、截断、打印、写盘前逐个脱敏（任意长度的敏感值及其 JSON 转义形式、Agora Basic 鉴权串、RTC Token、敏感字段名的值）。R1–R4 共 46 个归档文件已用全部服务端敏感值、其 JSON 转义形式及 Basic 串逐字扫描，命中 0。离线回归 `pnpm test:probe:point-speak` 11/11 通过：本地回显服务器把含引号与反斜杠的 5 字符密钥作为值、转义值和属性名回传；非法/悬空/未知参数在任何调用前失败且不建归档目录；`--only=intent` 只跑所选段落，选定端点成功时无需 Agora/Gemini 凭据即退出 0；显式 provider 缺配置失败。
> R1–R3 由修订前的探针生成；修订后的更严格判定（字节下标上下界且逐词不重叠前进、每句首字与指代按序出现、重复 `leave` 须为 `ErrConflict` 且原因说明正在关闭）已对 R1 的 6 份转录与 `leave` 记录离线复核，全部满足，因此继续引用，归档 JSON 未改动。
> 证据模式：音频全部为 **`synthetic`**（Gemini TTS 合成后按已知位置拼接），不能替代真人录音。

## 1. 六个问题（TechStack §4）：已验证 / 未知

| 问题 | 已验证（R1） | 未知 / 待验证 |
|---|---|---|
| ① Agora 服务、模型与账号能力 | 声网国际版 Conversational AI Engine v2。本地签发 AccessToken2（`007` 前缀）；`GET /agents` HTTP 200；以试用配置 `POST /join` HTTP 200，提交的 MLLM 为 vendor `gemini`、model **`models/gemini-3.8-live`**，`output_modalities:["text"]`、无欢迎语、`transcribe_agent:false`、`transcribe_user:true`、`idle_timeout:120`；返回 `agent_id/create_ts/status`。见 [`agora-join.redacted.json`](./probe-samples/2026-11-30T12-31-24-503Z/agora-join.redacted.json) | 「只输出文本」是否真的不产生下行音频，需入房验证（T04b） |
| ② 原始用户转录字段与时间 | — | 转录经 RTC `stream-message`（`data_channel:"datastream"`，protocol v2）下发，纯 Node 探针无法入房取得。字段、接收时间与片段时间语义在 **T04b 浏览器实测**后回填 |
| ③ 单位、时钟原点、partial/final、重发与修订 | 词时间：`start_offset/end_offset` 为秒字符串（如 `"0.800s"`），相对**上传音频起点**；Agora `leave` 首次 200，重复调用 HTTP 400 `{"detail":"ErrConflict","reason":"Conflict: The task is already in the process of shutting down."}`，见 [`agora-leave.redacted.json`](./probe-samples/2026-11-30T12-31-24-503Z/agora-leave.redacted.json) | Agora 转录的 partial/final、重发、修订规则（T04b）；量化方式（取整或截断）文档未说明 |
| ④ 词时间接口与中文切分 | Gemini Interactions API `POST /v1beta/interactions`，`models/gemini-3.5-transcribe`，`mode:{type:"verbatim", timestamp_granularities:["word"]}`，`language_codes:["cmn-Hans-CN"]`，内联 `{type:"audio", data:<base64>, mime_type:"audio/wav"}` 单次请求。中文**逐字**返回：「这」「个」分开，「这里」切为「这」「里。」；标点并入前一字。`start_index/end_index` 为 **UTF-8 字节下标**（6 次转录中每个词都携带下标且能按字节解码回原字） | 文档称开启词时间「可能降低识别准确率」；真人中文、口音、语速的切分未测 |
| ⑤ 声学时间是否相对上传起点 | 是：800 ms 前导静音后的首字在 6 次转录中都返回 `0.800s` | 浏览器页面时钟映射是另一误差项，由 T04a 承担 |
| ⑥ 耗时与误差 | 词时间：7.25 s 合成音频，6 次转录均首次成功，单次 2939–3737 ms。本样本所有偏移都是 100 ms 的整数倍（观察到的粒度） | 真人词起始误差须人工标注后测量 |

## 2. 合成录音偏移对照（R1，synthetic，不是定位误差结论）

拼接：800 ms 静音 + 「这个改成红色」 + 500 ms + 「这个改成蓝色」 + 500 ms + 「把这个挪到这里」 + 400 ms，各句先去首尾静音（10 ms RMS 门限）。参考值是拼接时每句的首个有声采样，不是人工标注；比较对象是该句窗口内返回的第一个字。

| 句子 | 参考起点 | 返回首字与起点 | 差值 |
|---|---|---|---|
| 这个改成红色 | 800 ms | 「这」800 ms | 0 |
| 这个改成蓝色 | 2990 ms | 「这」3000 ms | +10 |
| 把这个挪到这里 | 5140 ms | 「把」5100 ms | −40 |

24 kHz 与 16 kHz 各 3 次，首字起点完全一致。**但同一音频两种采样率的词边界并不完全相同**：每轮都是同样 4 处边界不同（24 kHz / 16 kHz）：第二句「改」终点 3700/3800 ms、「成」起点 3700/3800 ms；第三句「这里」的「这」终点 6800/6700 ms、「里。」6800–6900/6700–6800 ms。所有指代首字「这」的**起点**在两种采样率下相同（见 [R1 报告](./probe-samples/2026-11-30T12-31-24-503Z/probe-report.json) 的 `timing.rate-compare-r*`）。重复请求同一编码时结果一致。

## 3. 意图解析候选（R1–R4，每次两类用例，共 8 个用例/候选）

用例：①两个 ENTITY → 两条 `set_background`（m1 红、m2 蓝）；②ENTITY + LOCATION → `move_to`（m1→m2）。判定要求操作类型、指代、颜色/目的地全部正确。耗时为**含重试与退避等待的总耗时**，括号内为各次尝试。

| 候选 | 成功用例 | 含重试总耗时 | 说明 |
|---|---|---|---|
| `gemini-3.8-flash` | 0/8 | — | 全部 503「high demand」/429/超时 |
| `gemini-3.5-flash` | 5/8 | 成功 5 例 14.2–68.9 s；失败 3 例 5.1–94.5 s | 多次 30 s 超时或 429 后重试 |
| `gemini-3.1-flash-lite` | 8/8 | 1.0–27.2 s | 2/8 需重试（首次 503）；一次单次请求 27.2 s |
| OpenAI 兼容端点（R4 记录：`https://xfastapi.ai/v1`，变量族 `CODING_AGENT_*`，模型 `gpt-6.1-sol`） | 8/8 | 2000–6038 ms | 8/8 均首次成功 |

## 4. 冻结决定（configVersion `v1`）

- **时间 provider**：`gemini` / `gemini-3.5-transcribe`，内联 WAV，`verbatim + word`，`cmn-Hans-CN`。上传采用 16 kHz 单声道 PCM16：本样本中首字起点与 24 kHz 一致、体积小 1/3；已知代价是部分词内边界相差 100 ms（§2），因此绑定只使用指代首字的**起点**，不依赖词终点。重采样在浏览器实际执行并记录方法。
- **意图模型**：**OpenAI 兼容端点（`INTENT_PROVIDER=openai-compatible`）**。依据：R1–R4 的 8 个用例全部首次成功，含重试总耗时 2000–6038 ms；Gemini 各候选在本日出现 503/429/超时，flash-lite 虽单次可低至 1.0 s，但有 27.2 s 的单次请求和 2/8 需重试。探测时端点经 `CODING_AGENT_*` 提供；部署时按 §11.2 写入 `INTENT_PROVIDER=openai-compatible` 与 `INTENT_*`（同一端点与模型），并以 `--only intent` 复测确认连到的是该端点。线上只保留这一条意图路径；`gemini-3.1-flash-lite` 作为已记录的替代候选，不同时上线。
- **时间与意图分属两家供应商**：避免单一 Gemini 容量波动同时拖垮两步；代价是部署需要两组服务端凭据。
- **Agora**：只承担实时连接与用户转录；MLLM 以 text-only、无欢迎语加入；客户端不播放远端音轨。
- **`leave` 结果判定**：2xx 为成功；HTTP 404、或 HTTP 400 且 `detail` 为 `ErrConflict`、`reason` 说明正在关闭，视为「已结束」（缺少该原因的 `ErrConflict` 不算）；其他 4xx/5xx 均为失败并保留原因。404 尚未实际观察到，按 Agora 语义保留。
- **下标换算**：`start_index/end_index` 按 UTF-8 字节解码为 UTF-16 跨度；任何词缺下标或解码不一致时，该词跨度标记 `missing`，不补齐。

## 5. 未完成项

1. Agora v2 用户转录原始包：字段、partial/final、重发与修订规则（T04b 浏览器实测后回填 §1 ②③）。
2. 真人中文录音（含已知停顿）的词起始人工标注与误差：需作者录音，在最终验收阶段完成。
3. `idle_timeout` 的实际语义、离开频道后远端多久清理：T05/T08 实测。
4. 线上 Vercel 区域到 Google 与意图端点的实际网络耗时：T08 部署后测量。
