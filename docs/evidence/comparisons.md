# 方案对比与选型证据（三组关键取舍）

> 本文件详细记录 Forma「边说边指」开发过程中三组核心备选方案的同条件对照、源码规则差异、真机区分样本拆解与最终取舍理由，供 `recipe.md` 第 4 节查阅与复验。  
> 关联证据：[`comparison.csv`](./comparison.csv)（11 轮同条件离线回放）、[`trials.csv`](./trials.csv)（12 轮真人实测指标）、[`live-trials-report.md`](./live-trials-report.md)（真人五场景明细）、[`managed-mode-live-bench.json`](./managed-mode-live-bench.json)（声网 v2.14 Managed Mode 控制面与 Chromium 三轮实测抓包）、[`ai-factchecks.md`](./ai-factchecks.md)（一手官方文档核验）、[`decisions.md`](./decisions.md)（架构决策台账）。

---

## 判断依据（优先级由高到低）

编辑类交互与闲聊助手的容错完全不同——错改一个按钮或把元素移错位置，比停下来让用户点选确认更伤体验。全部三组方案比较统一按以下四条判据排序：

1. **零静默误改**：宁可在高冲突时暂停澄清，也不猜测性修改错误元素；
2. **容忍真实的手口异步**：真人经常先指完移开再开口（11 轮主测人手均早于开口 `155–1764 ms`）；
3. **冲突时低成本恢复**：澄清确认直接复用已有绑定与意图，零重录、零重转写；
4. **真实环境抗噪与低延迟**：面对桌面持续主机风噪（`-35 ~ -45 dBFS`）仍能稳定收音、低延迟返回词级时间。

| 编号 | 对比维度 | 未采用备选方案 | 最终采用方案 | 评估方式 | 最具区分度的样本 / 场景 |
|---|---|---|---|---|---|
| 对比 1 | 指代对齐策略 | 基线 A：`instant`（仅查开口瞬时） | 方案 B：`bounded-lookback`（有界回看 + 冲突澄清） | **11 轮真人样本同条件离线回放**（[`comparison.csv`](./comparison.csv)） | SC-05 三卡片匀速快扫（`ptt-sc05-3cards-turn-1`，`instant` 静默盲改中间卡片 E）、SC-04 先指后说（`ptt-sc04-turn-12`、`auto-sc04-turn-26`）与 SC-05 快扫三元素（`ptt-sc05-turn-15`、`auto-sc05-turn-7`） |
| 对比 2 | 语音与词时间架构 | Agora ConvoAI v2.14 [Managed Mode](https://docs.agora.io/en/ai/build/managed-mode)（2A 纯流式对齐 / 2B 混合实时字幕+播报）；以及同链路 Gemini `gemini-3.5-transcribe` | Agora 无状态单轨 RTC + 16 kHz 旁路 Deepgram `nova-3` 预录词时间 | **一手官方文档/源码核查 + 本地隔离工作树 Chromium 端到端抓包实测**（[`managed-mode-live-bench.json`](./managed-mode-live-bench.json)） | SC-01 双改色（`ptt-sc01-turn-1`）与 SC-03 半秒快说（`ptt-sc03-turn-8`，两「这个」仅隔 `640 ms`） |
| 对比 3 | 主机噪声治理 | 单点修补前端能量 VAD（6 个已回滚 commit：`0b06cd6→9cd6efd`） | 整体交互兜底：`ANS` + 按住空格 PTT + 服务端越界幻觉拦截（`ac6da7a→044a2b8`） | **同一台电脑 `-35 ~ -45 dBFS` 主机噪声实测对照** | 持续主机风噪下 5 轮 PTT 主测（底噪降至 `-64.6 ~ -80.4 dBFS`，5/5 稳定通过） |

---

## 对比 1：指代对齐策略——基线 A `instant` vs 最终方案 B `bounded-lookback`

### 1.1 算法机制与参数对照

两套策略实现在同一个共享纯函数 [`packages/shared/src/point-speak/resolver.ts`](../../packages/shared/src/point-speak/resolver.ts) 中，线上服务端与离线回放脚本 [`scripts/point-speak/replay.mjs`](../../scripts/point-speak/replay.mjs) 逐行共用同一份逻辑，区别仅在于 `config.mode`：

| 维度 | 基线 A：`instant`（未采用） | 最终方案 B：`bounded-lookback`（`configVersion: "v1"`） |
|---|---|---|
| 开口瞬间命中元素 | 直接绑定该元素，不检查窗口抖动或刚进入冲突 | 检查起音不确定度窗口 `[t − u, t + u]`：若同时出现其他元素且中心元素占比 `< 60%`（`dominance: 0.6`），或进入该元素不足 `250 ms`（`recentEntryMs`）且此前在回看窗内有 `≥ 80 ms`（`minDwellMs`）的未解释竞争停留，则判 `ambiguous` 进澄清；多指代通过 `rivalCutoff()` 截断上一指代已解释的停留，避免半秒快说误报冲突 |
| 开口瞬间在留白区 | 直接返回 `unresolved` | 在 `[t − 1500 ms, t + u]`（`lookbackMs: 1500`）内统计所有元素停留：若仅触碰 1 个元素直接召回；若多元素，需主停留 `≥ 80 ms` 且 `> 2 ×` 次停留才作为历史候选，且要求起音窗口 `[t − u, t + u]` 内不得出现与之矛盾的元素，否则一律判 `ambiguous` 交给 [`ClarifyBar.tsx`](../../apps/studio/src/point-speak/ClarifyBar.tsx) 点选（零重转写） |
| 位置指代（「这里」） | 直接取开口瞬时坐标 | 检查 `[t − u, t + u]` 内指针最大位移是否 `≤ 120 px`（`locationSpreadPx`）；抖动超限则返回候选落点澄清，离开画布时回看 `1500 ms` 内最后画布坐标 |

### 1.2 同条件 10 轮真人样本离线回放结果

使用同一份原始词起音、同一份鼠标轨迹与同一份场景快照，通过以下命令离线回放全部 **11 轮主测真人样本**（6 轮按住空格 PTT + 5 轮早期自动 VAD，完整 CSV 见 [`comparison.csv`](./comparison.csv)）：

```bash
pnpm replay:point-speak -- --input docs/evidence/live-traces --out-csv docs/evidence/comparison.csv
```

**汇总对比**：

| 策略（同批 11 轮真人样本） | 自动命中 (`ready`) | 静默误改 | 澄清防误改 (`clarify`) | 直接未命中 (`unresolved`) | 差异样本 |
|---|---:|---:|---:|---:|---|
| 基线 A：`instant`（未采用） | `6` | **`1`** | `0` | **`4`** | 2 轮 SC-04 + 2 轮 SC-05 直接未命中；三卡片匀速快扫静默盲改中间卡片 E |
| 方案 B：`bounded-lookback`（最终） | **`8`** | `0` | **`3`** | **`0`** | 2 轮 SC-04 准确召回；3 轮 SC-05（含三卡片）澄清兜底 |

**11 轮逐例结果对照**：

| 样本 (`caseId`) | 场景 | 实际口令 | 基线 A (`instant`) | 方案 B (`bounded-lookback`) | 是否区分 |
|---|---|---|---|---|---|
| [`ptt-sc01-turn-1`](./live-traces/PTT-SC-01-turn-1.json) | SC-01 | 「把这个改成红色把这个改成蓝色」 | `ready` (`btn-buy` 红 / `btn-save` 蓝) | `ready` (`btn-buy` 红 / `btn-save` 蓝) | 否 |
| [`ptt-sc02-turn-6`](./live-traces/PTT-SC-02-turn-6.json) | SC-02 | 「把这个挪到这里」 | `ready` (`btn-buy -> (517,287)`) | `ready` (`btn-buy -> (517,287)`) | 否 |
| [`ptt-sc03-turn-8`](./live-traces/PTT-SC-03-turn-8.json) | SC-03 | 「这个红这个蓝」（两词隔 `640 ms`） | `ready` (`card-01` 红 / `card-02` 蓝) | `ready` (`card-01` 红 / `card-02` 蓝) | 否 |
| [`ptt-sc04-turn-12`](./live-traces/PTT-SC-04-turn-12.json) | **SC-04** | 「这个改成红色。」（离 B `301 ms`） | **`unresolved`** | **`ready` (`btn-save` 红)** | **是** |
| [`ptt-sc05-turn-15`](./live-traces/PTT-SC-05-turn-15.json) | **SC-05** | 「这个改成蓝色。」（扫 B→A→C） | **`unresolved`** | **`clarify` (`[A, B]`)** | **是** |
| [`ptt-sc05-3cards-turn-1`](./live-traces/PTT-SC-05-3cards-turn-1.json) | **SC-05** | 「把这个改成红色」（匀速扫 D→E→F） | **`ready` (`card-02` 红，静默盲改)** | **`clarify` (`[E, D, F]`)** | **是** |
| [`auto-sc01-turn-4`](./live-traces/SC-01-turn-4.json) | SC-01 | 「把这个改成红色,这个改成蓝色。」 | `ready` (`btn-buy` 红 / `btn-save` 蓝) | `ready` (`btn-buy` 红 / `btn-save` 蓝) | 否 |
| [`auto-sc02-turn-6`](./live-traces/SC-02-turn-6.json) | SC-02 | 「把这个挪到这里」 | `ready` (`btn-buy -> (490,324)`) | `ready` (`btn-buy -> (490,324)`) | 否 |
| [`auto-sc03-turn-5`](./live-traces/SC-03-turn-5.json) | SC-03 | 「这个红这个蓝」（两词隔 `800 ms`） | `ready` (`btn-buy` 红 / `btn-save` 蓝) | `ready` (`btn-buy` 红 / `btn-save` 蓝) | 否 |
| [`auto-sc04-turn-26`](./live-traces/SC-04-turn-26.json) | **SC-04** | 「这个改成红色。」（离 A `442 ms`） | **`unresolved`** | **`ready` (`btn-buy` 红)** | **是** |
| [`auto-sc05-turn-7`](./live-traces/SC-05-turn-7.json) | **SC-05** | 「这个改成红色。」（扫 A→B→C） | **`unresolved`** | **`clarify` (`[B, A]`) → 点选 B 生效** | **是** |

### 1.3 五个区分样本的毫秒级拆解

1. **SC-05 三卡片匀速快扫 · [`ptt-sc05-3cards-turn-1`](./live-traces/PTT-SC-05-3cards-turn-1.json)**（PTT 补录，唯一出现静默误改的样本）
   - 行为轨迹：一句「把这个改成红色」中匀速扫过 **D（`card-01`，`817 ms`）→ E（`card-02`，`587 ms`）→ F（`card-03`，`622 ms`）**。Deepgram 把「把这个」合成一个词（`720–1440 ms`），「这个」按比例插值到进入 E 后 `+201 ms`，不确定度扩到 `±725 ms`。
   - 基线 A：开口瞬间指针正在 E 上，直接 `ready` 把 `card-02` 改红；可三张卡停留几乎均等，这是一次**静默盲改**。
   - 方案 B：起音窗口横跨 D/E/F，E 只占 `40%`（`< dominance 60%`），拒绝盲猜，弹出三元素澄清条 `[E, D, F]`。`resolver.ts` 实录判定：
     > `onset window ±725 ms spans card-02, card-01, card-03; card-02 holds 40% (< 60%)`

2. **SC-04 先指后说 · [`ptt-sc04-turn-12`](./live-traces/PTT-SC-04-turn-12.json)**（PTT 主测）
   - 行为轨迹：指针在 **B（`btn-save`）** 停留 `3362 ms`，随后移入留白区 **`301 ms`** 才说出「这个改成红色。」（起音不确定度 `u = ±83.8 ms`）。
   - 基线 A：开口瞬间鼠标已在留白区，直接 `unresolved`。
   - 方案 B：在 `[−1500, +84] ms` 窗口内检索到唯一元素 `btn-save`（窗口内停留 `1199 ms`），直接召回并改红。`resolver.ts` 实录判定：
     > `no target at the onset; btn-save is the only element touched within the lookback window [−1500, +84] ms`

3. **SC-04 先指后说带擦边 · [`auto-sc04-turn-26`](./live-traces/SC-04-turn-26.json)**（自动 VAD）
   - 行为轨迹：离开 **A（`btn-buy`）** 后 **`442 ms`** 才开口，途中极短擦过 **B（`btn-save`）** 仅 **`11 ms`**。
   - 基线 A：开口瞬间在留白区，直接 `unresolved`。
   - 方案 B：在 `[−1500, +103] ms` 窗口内统计出 `btn-buy` 停留 `1067 ms` vs `btn-save` 仅 `11 ms`，因 `11 ms < minDwellMs (80 ms)` 且满足 `> 2 ×` 优势比，自动滤除擦边并召回 A。`resolver.ts` 实录判定：
     > `no target at the onset; btn-buy dwelt 1067 ms vs btn-save 11 ms within the lookback window [−1500, +103] ms`

4. **SC-05 划过三元素 · [`ptt-sc05-turn-15`](./live-traces/PTT-SC-05-turn-15.json)**（PTT 主测）
   - 行为轨迹：一句「这个改成蓝色。」前后快速扫过 **B（`505 ms`）→ 留白（`239 ms`）→ A（`16 ms + 342 ms`）→ C（`351 ms`）**。词起音落在 B/A 间隙，`±88.3 ms` 窗口尾部在 `+69 ms` 处擦入刚到达的 A（窗口内 `16 ms`）。
   - 基线 A：起音落在空白间隙，直接 `unresolved`。
   - 方案 B：检测到“回看历史主停留 `btn-save`（`505 ms`）”与“起音窗口新进入 `btn-buy`（`16 ms`）”指向不同元素，拒绝盲猜，弹出澄清条 `[A, B]`。`resolver.ts` 实录判定：
     > `no target at the onset; the onset window and the earlier history point at different elements: btn-save 505 ms, btn-buy 16 ms within [−1500, +88] ms`

5. **SC-05 划过三元素并零重转写恢复 · [`auto-sc05-turn-7`](./live-traces/SC-05-turn-7.json)**（自动 VAD）
   - 行为轨迹：快速扫过 **A→B→C**，起音落入 A/B 之间 `163 ms` 缝隙，历史主停留 `btn-buy`（`749 ms`）与 `±85.1 ms` 窗口内刚进入的 `btn-save`（`48 ms`）冲突。
   - 对比结果：基线 A 直接 `unresolved`；方案 B 弹出澄清条 `[B, A]`，用户点击 **B** 后本地直接复用已解析意图，**`0 ms` 重转写**完成改红。

### 1.4 选型理由与诚实边界

- **为什么选 B**：当用户手完全停稳再开口时（SC-01～SC-03，6 轮），A 与 B 表现完全一致；但在真实操作更常见的“先指后说”和“快速扫过”里（5 轮），A 4 轮直接 `unresolved`、1 轮静默盲改，B 用“高冲突时点选一次澄清”换回了 **11/11 零静默误改、零直接失手**，且不牺牲 SC-03 半秒双指代的精度（靠 `rivalCutoff` 切掉第一词停留）。
- **明确边界**：若离开元素超过 `1500 ms`、快速连读导致 ASR 吞字，或匀速扫过三元素未留下任何优势停留，方案 B 依然会退回澄清或 `unresolved`——这正是“零静默误改”优先级的刻意设计。

---

## 对比 2：语音与词时间架构——Agora ConvoAI v2.14 Managed Mode vs「单轨 RTC + 预录词时间 ASR」

### 2.1 三种候选架构对照（含一手协议证据）

围绕“能否借力声网 v2.14 [Managed Mode](https://docs.agora.io/en/ai/build/managed-mode) 免第三方 Key 跑通级联能力（`deepgram nova-3` / `ares` ASR + `openai gpt-4o-mini` + `minimax` TTS + [`/speak`](https://docs.agora.io/en/api-reference/api-ref/conversational-ai/speak)）”，我们把候选架构细分为 **2A（纯声网流式）**、**2B（Managed 混合方案）** 与 **最终线上方案** 做同场对比：

| 维度 | 备选 2A：Managed 纯流式字幕对齐 | 备选 2B：Managed 混合方案（实时字幕 + `/speak` 播报 + 16 kHz 旁路） | 最终方案（线上采用）：无状态单轨 RTC + 16 kHz 预录词时间 |
|---|---|---|---|
| 第三方 Key | 仅需 `AGORA_APP_ID` + `AGORA_APP_CERTIFICATE`（免第三方 ASR/LLM/TTS Key） | 声网侧免第三方 TTS/ASR Key；词时间旁路另需 1 个 ASR Key | 仅用 Agora 签发短期 `AccessToken2`，配合 1 个词时间 ASR Key（默认 Gemini，线上切 Deepgram `nova-3`） |
| **用户词级声学起音** | **不可得**：[`SttMessage.proto`](https://docs.agora.io/en/realtime-media/speech-to-text/build/process-transcription-data/parse-data) 已将 `Word.start_ms` 置为 `reserved 2, 3, 5;`；[`sub-render.ts#L736-L739`](https://github.com/AgoraIO-Conversational-AI/agent-client-toolkit-ts/blob/4bd25ab2799ddaa0e1a6f484a7fbcd37f56ab815/src/rendering/sub-render.ts#L736-L739) 证实 `WORD` 仅作用于助手下行 TTS；实测 30 个 `user.transcription` 包全部 `wordsCount=0` | 靠 **16 kHz 旁路**拿完整词级起音（与最终方案相同） | **完整可得**：按采样帧换算到 `performance.now()` 时钟（Deepgram 实测 `80 ms` 步进），网络 RTT 不引入任何对齐抖动 |
| 半秒双指代精度 | **实测不可用**：流式到达滞后 **`+1241 ~ +2062 ms`** 且存在整句同包粘连，必串改 | 准确率与最终方案一致（`SC-01` / `SC-03` 均精准命中） | 在真实 `640 ms` 双指代快说中精准绑定双目标 |
| 建连开销 | 每次「开始」需云端 `/join` + Agent 入会，实测耗时 **`2.43–2.52 s`** | 同左，每次开麦多等 **`2.43–2.52 s`** | 仅本地开麦建 RTC 通道，无云端 Agent 入会等待 |
| 交互体感 | 说话中有实时字幕（尤其 `ares` 逐字跳字），无语音回执（LLM 若开启易抢话） | 兼顾**实时字幕** + **`/speak` 真声播报回执/澄清**（`1.14–1.30 s` 开口） | 安静页内文字/定位标反馈，适合高频连续画布编辑 |
| 运行成本与包体积 | 常驻按分钟计费（含 300 分钟免费额度），发呆思考也扣时，前端多 **`1.41 MB`** RTM SDK | 同左，且退房竞态可能残留意图超时前云端实例 | 无云端空转 Agent，不说话零消耗，零 RTM 包体积开销 |

### 2.2 本地隔离工作树真机实测（控制面探针 + Chromium 真人 WAV 三轮抓包）

为用实测数据而非单纯纸面推理验证上述判断，我们在不改动线上主分支 `044a2b8c` 的前提下，基于 `044a2b8c` 新建本地隔离工作树，仅使用项目现有 `AGORA_APP_ID` + `AGORA_APP_CERTIFICATE` 现签的 Token Auth（`Authorization: agora token=...`，不带 `CUSTOMER_ID/SECRET`、零第三方 ASR/TTS Key）完整跑通控制面与真机浏览器端到端链路（脱敏原始汇总见 [`managed-mode-live-bench.json`](./managed-mode-live-bench.json)）。

**（1）控制面 API 探针（3 种 Managed Mode 组合均一次返回 HTTP 200）**：

| 探针组合 | ASR / EoS / TTS | `POST /join` | `GET /agents/{id}` | `POST /speak` | `POST /leave` |
|---|---|---:|---|---:|---:|
| 1. 显式 `credential_mode: "managed"` + VAD | `deepgram nova-3 (zh-CN)` + `speech-2.8-turbo` | `200` (`1709 ms`) | `200` (`RUNNING`) | `200` (`267 ms`) | `200` (`645 ms`) |
| 2. 顶层 `preset` + Manual EoS | `deepgram_nova_3,openai_gpt_4o_mini,minimax_speech_2_8_turbo` | `200` (`1367 ms`) | `200` (`RUNNING`) | `200` (`374 ms`) | `200` (`186 ms`) |
| 3. 内置 ARES + 显式 `managed` TTS | `ares (zh-CN)` + `speech-2.6-turbo` | `200` (`1304 ms`) | `200` (`RUNNING`) | `200` (`293 ms`) | `200` (`374 ms`) |

**（2）Chromium 注入真人实录 WAV 三轮端到端抓包（前置 `3000 ms` 静音，语音从 `3000 ms` 起）**：

使用真实 Chromium 加载生产构建前端，向虚拟麦克风注入真机录制的 `PTT-SC-01-turn-1`（「把这个改成红色把这个改成蓝色」）与 `PTT-SC-03-turn-8`（「这个红这个蓝」，两「这个」相距 `640 ms`、指针在 `card-01` → `card-02` 切换间隙仅 `26 ms`）48 kHz WAV，同时同步回放鼠标轨迹与 WebAudio 远端电平采样（3 轮均 `0` 报错）：

| 实测轮次 | 建连 / Agent 入会（`join` API） | RTM `user.transcription` 抓包（相对 WAV `t=0`，起音 `3000 ms`） | 16 kHz 旁路对齐结果 | `/speak` 与 MiniMax TTS 远端音频 |
|---|---|---|---|---|
| **1. `deepgram + vad`**（[`ptt-sc01-turn-1`](./live-traces/PTT-SC-01-turn-1.json)） | `2267 ms` / `2517 ms`（`1460 ms`） | 共 **5 包**（`hasWords=false`）；首包 **`6262 ms`** 才整句吐出 `"把这个改成红色"`（滞后第 1 词 `4200 ms` 达 **`+2062 ms`**，此时鼠标已在 `5061 ms` 移到 B）；**`7606 ms`** 吐出整句 | **A 红 / B 蓝，C 未动** | `speak` `495 ms`；首帧音频 **`1140 ms`**；峰值 **`-17.1 dBFS`**（`61` 帧）；`/speak` 前 **`0` 帧误播** |
| **2. `deepgram + manual`**（[`ptt-sc03-turn-8`](./live-traces/PTT-SC-03-turn-8.json)） | `2263 ms` / `2431 ms`（`1273 ms`） | 共 **17 包**（`hasWords=false`、`startMs=0`）；`4970 ms` 误识别 `"中"`，`5975 ms` 变 `"圣母圣科"`，**`6025 ms`** 整包吐出 `"圣母圣科这个红这个蓝"`；直刷到 `16075 ms` 仍每秒重发 `final=false` | **D 红 / E 蓝，C 未动** | `speak` `441 ms`；首帧音频 **`1296 ms`**；峰值 **`-15.6 dBFS`**（`63` 帧）；`/speak` 前 **`0` 帧误播** |
| **3. `ares + vad`**（[`ptt-sc03-turn-8`](./live-traces/PTT-SC-03-turn-8.json)） | `2342 ms` / `2476 ms`（`1559 ms`） | 共 **8 包**（`hasWords=false`）；逐字到达：`5281 ms` `"这"`（滞后第 1 词 `4040 ms` **`+1241 ms`**）→ `5402 ms` `"这个"` → `6002 ms` `"这个红，这个"`（滞后第 2 词 `4680 ms` **`+1322 ms`**）→ `6205 ms` `"这个红，这个蓝"` | **D 红 / E 蓝，C 未动** | `speak` `369 ms`；首帧音频 **`1294 ms`**；峰值 **`-17.4 dBFS`**（`63` 帧）；`/speak` 前 **`0` 帧误播** |

### 2.3 优缺点实测拆解与最终取舍理由

1. **为什么彻底排除「备选 2A：纯声网流式对齐」（三条实测铁证）**：
   - **无词时间戳**：3 轮合计 **30 个 `user.transcription` RTM 包**全程 `hasWords=false, wordsCount=0`（只有助手播报的 `assistant.transcription` 带有 `words[]`），与 `SttMessage.proto` / `sub-render.ts` 源码核查 100% 吻合。
   - **Deepgram Managed 中文同包粘连 + 乱码**：在 `SC-01` 里直到第 1 个「这个」开口后 **`+2062 ms`** 才整句发包；在 `SC-03`（`manual` EoS）里把相距 `640 ms` 的两个「这个」（`4040 ms` 与 `4680 ms`）合并在 **`6025 ms` 同一个包里同时首次出现**（前附 `"圣母圣科"` 幻觉字且 `startMs=0`），减去任意 VAD 延迟都会算出完全相同的时刻，无法分辨 `card-01` 和 `card-02`。
   - **ARES 中文逐字流式仍远慢于鼠标切换**：`ares + vad` 是三者中流式粒度最好的，但第 1 个 `"这"` 到达客户端仍要 `5281 ms`（相对 `4040 ms` 开口滞后 **`+1241 ms`**），而真实鼠标早在 **`4398 ms`** 就已离开 `card-01` 停在 `card-02` 上。就算硬扣局部固定 VAD 延迟，第 1 个「这个」依然会落进 `card-02` 的停留区间造成静默串改（直接违反判据 ①）。
2. **为什么也不将「备选 2B：Managed 混合方案」合入线上正式版**：
   - **已实测验证的优点**：免第三方 TTS/ASR Key 确实立即可用；开启 `ares + vad` 并在 `system_messages` 约束 LLM 只回 `"。"` 时，说话期间有逐字字幕反馈，`/speak` 前 `0` 帧误播，执行后约 **`1.14–1.30 s`** 即能听到自然中文女声播报（`-15.6 ~ -17.4 dBFS`），同时靠 16 kHz 旁路保留了 `100%` 指代准确度。
   - **未采用的实际代价**：① **建连慢**：每次点「开始」须额外等待 **`2.43–2.52 s`** 等云端 Agent 入会（线上单轨 RTC 秒连）；② **管线语义错位**：ConvoAI 默认“一问一答”，`vad` 每句完结都要白跑一轮 LLM，`manual` EoS 虽拦住 LLM 却会引发 Deepgram 长达 16 秒的旧字幕重复刷新；③ **计费与僵尸实例风险**：挂着画布思考也按分钟扣 ConvoAI 300 分钟免费额度，且前端退房竞态容易留下远端实例（第 3 轮实测即靠脚本 `post-clean` 补调 `/leave` 才清空至 `list: []`）；④ **包体积膨胀**：前端须额外引入 `agora-rtm` SDK（构建产物单 chunk 达 **`1.41 MB`** / gzip `~439 KB`）。因此线上正式版保持极简的「单轨 RTC + 16 kHz 旁路」，而本组隔离实测保留作为完整选型证据。

### 2.4 同链路词时间引擎实测对比（Gemini vs Deepgram）

确定「单轨 RTC + 预录词时间旁路」后，系统在 [`server/point-speak/timing-provider.ts`](../../server/point-speak/timing-provider.ts) 支持通过 `TIMING_PROVIDER` 无缝切换词时间引擎，并做了真机对照：

| 引擎 | 中文词时间步进与格式 | 实测延迟与稳定性 | 线上角色 |
|---|---|---|---|
| `gemini-3.5-transcribe`（默认零额外凭据） | `100 ms` 步进，中文按单字切分，`start_index` 为 UTF-8 字节下标（见 [`ai-factchecks.md`](./ai-factchecks.md) FC-04） | 实测单轮耗时 **`3–4.2 s`**，免费层连续多轮试测频繁触发 `429` 限流 | 保留为官方默认配置（无 Deepgram Key 时开箱即跑） |
| `deepgram` `nova-3`（当前线上） | 12/12 轮实测严格 **`80 ms`** 步进（代码设 `50 ms` 下限兜底），UTF-8 字节跨度一致 | 11 轮主测 ASR 耗时 **`82–1264 ms`**，中位数 **`269 ms`**，连续实测零 `429` | **当前线上默认**，同时结合确定性中文规则解析（`0 ms`）压低整轮体感延迟 |

---

## 对比 3：主机噪声治理——「单点修前端能量 VAD」vs「整体交互兜底」

### 3.1 同一噪声环境下的对比背景

真人试测环境为一台持续输出 **`-35 ~ -45 dBFS`** 稳态风噪/电流底噪的桌面主机。在该环境下，自动听写模式出现了两个严重问题：

1. **持续抢麦**：稳态底噪频繁跨过能量阈值，自动开启并封口无效片段；
2. **纯噪声幻觉词**：纯风噪切片送给 ASR 后，偶尔会返回词起音超出整段录音长度的幻觉词（如 `startOffsetMs >= clipMs + quantumMs`）。

### 3.2 两种治理路径的实测对照

| 维度 | 备选路径：单点修补前端能量 VAD（已整体回滚） | 最终路径：整体交互兜底 + 服务端硬防线 |
|---|---|---|
| 提交轨迹 | 连续 6 个 commit（`0b06cd6` → `9cd6efd`），随后于 [`629ba2c`](https://github.com/lucas045057-eng/Forma/commit/629ba2c) 整组回滚 | [`ac6da7a`](https://github.com/lucas045057-eng/Forma/commit/ac6da7a) → [`044a2b8`](https://github.com/lucas045057-eng/Forma/commit/044a2b8) |
| 核心改动 | 在浏览器端能量 VAD 内叠加基频自相关检测、周期性判定与 10 秒稳态底噪学习状态机 | ① 开启 WebRTC `ANS` 噪声抑制；② 新增「按住空格说（PTT）」作为嘈杂环境备选（左手按住空格、右手移鼠标，松开按真实松手帧封口）；③ 在 [`server/point-speak/align.ts`](../../server/point-speak/align.ts) 保留服务端 `startOffsetMs >= clipMs + quantumMs` 越界幻觉词与空转写硬拦截 |
| 实测底噪水平 | 仍在 `-35 ~ -45 dBFS` 区间波动 | 5 轮 PTT 实测底噪压降至 **`-64.6 ~ -80.4 dBFS`**（见 [`live-trials-report.md`](./live-trials-report.md)） |
| 实测表现与副作用 | 仍反复抢麦，且复杂阈值状态机开始误截轻声字头（如首字切丢），代码复杂度激增 | 按下空格键本身的 `-10 ~ -25 dBFS` 瞬态轻响被 Deepgram 干净忽略；**5/5 场景稳定通过、零抢麦、零幻觉误改**；且服务端越界拦截按 `startOffsetMs` 判定，未误杀 [`ptt-sc02-turn-6`](./live-traces/PTT-SC-02-turn-6.json) 中起音有效（`2160 ms`）、仅尾边界 `2960 ms > 2654 ms` 略溢出的正常词 |

### 3.3 选择理由

单点在能量 VAD 里堆叠信号处理启发式规则，本质上是在与不可控的物理麦克风底噪军备竞赛——每补一个阈值都会伤及正常轻声发言，陷入越修越脆的死循环。整组回滚后改为“前端 `ANS` 降噪 + 把起止边界交给直观的空格 PTT + 服务端守住越界幻觉底线”，既保留了安静环境下的自动听写体验，又在嘈杂真机上用极简代码换来了高一个量级的稳定性（完整回滚前因另见 [`ai-factchecks.md`](./ai-factchecks.md) FC-06）。
