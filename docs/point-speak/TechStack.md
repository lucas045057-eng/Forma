# Forma「边说边指」技术方案与工程规范

> 版本：1.0 · 2026-11-30  
> 产品规格：[PRD.md](./PRD.md)  
> 目标：用可观测、可复现的时间链路完成指代绑定，并交付 Vercel 真实试用版本。  
> 架构：沿用 React / TypeScript / Vite；独立试用构建；Agora 实时连接；浏览器保留音频与指针；单个自包含请求完成词时间、意图与绑定；受限场景操作在浏览器原子应用。  
> 执行：严格使用用户指定的 Claude Main / Codex Reviewer / Gemini Advisor 流程。本文不授权并行写手，也不代表已运行下面的命令或通过实验。

## 1. 基线、证据与研究修订

### 1.1 代码基线

本方案参考仓库 `lucas045057-eng/Forma` 的提交 `4a19c714b7b7ef1cc633b7e9ed90326a4067b037`。Main 启动时记录实际 HEAD、分支、工作区变更与已有新实现；不能假设仓库仍停留在该提交。

已核查的基线事实：

- `packages/bridge/src/index.ts` 的移动事件主要更新高亮，点击上报选取。
- `apps/studio/src/voice-copilot-state.ts` 的单一 timestamp 缺失时回退 `Date.now()`；它不能直接代表用户词的发声时间。
- `apps/server/src/speech/copilot-service.ts` 保存单个进程内 active 会话，并构造当前单选上下文。
- 源码标记插件仅在 Vite serve 启用；试用生产构建需要显式开启必要标记和 bridge。
- 同一源码组件可以渲染多个实例，源码位置不能替代实例 ID。

保留旧代码、已完成的新代码和真实 Git 历史。无关本地工作台不进入试用入口依赖图；不执行整仓清空。

### 1.2 对研究建议的采用方式

| 研究内容 | 本方案决定 |
|---|---|
| Agora 回包时间不能直接充当用户词时间 | 采用；保存接收时间和声学偏移两个字段 |
| 浏览器本地音频与指针双轨采集 | 采用；增加显式时钟映射和不确定性记录 |
| 运动学驻留、拐点和单调 DP | 保留为增强候选；先建立可测的简单基线 |
| DOM Patch | 收敛为试用场景状态操作，避免任意 DOM 重排及 React 状态失配 |
| 分数自动得到95%后验概率 | 不采用；score/margin 仅为启发式评分 |
| 词时间减指针 apex 等于定位误差 | 修正；它是手势—语音间隔，误差另用人工音频标注 |
| 因可撤销而默认对歧义目标先改 | 初版不采用；先高亮澄清，再提交整轮 |
| 4秒/6秒回看、80ms驻留等 | 作为实验候选；按开发样本冻结配置，不视为普遍规律 |
| 30–80ms精度、300–600ms额外延迟等 | 未获得本项目实测支持；不得写入成果或硬保证 |
| Custom LLM SSE 天然解决同步 | 不采用这一假设；跨请求仍需关联与共享状态 |

「当前 Forma 的 Agora 路径尚未验证词时间」不能写成「所有 MLLM 都没有词时间」。Google Live 的当前文档存在可选词时间配置，但 Agora 是否支持配置与透传、中文是否可用，仍需真实探测。[S2][S3]

## 2. 技术栈

| 层 | 决定 | 约束 |
|---|---|---|
| 运行时 | Node.js 24；pnpm 11，优先沿用基线 `pnpm@11.17.0` | 先检查当前 lockfile，不顺手全量升级 |
| 前端 | React 19、TypeScript、Vite 7，沿用已有依赖 | 独立入口，不引入 Next.js 重写 |
| 预览 | 同源 iframe、现有 bridge、受控 React 场景 | 稳定实例 ID、明确坐标、声明式状态 |
| 音频 | Agora Web SDK、MediaStreamTrack、Web Audio / AudioWorklet | 复用同一麦克风来源，不重复申请两套采集 |
| 时间戳 | 选定一个经真实账号验证的词时间供应商 | 第一轮探测后冻结 provider、model 和字段契约 |
| 意图解析 | 服务端模型调用，沿用可用模型凭据 | 结构化输出、运行时校验；不允许模型自造时间或目标 |
| 服务端 | Vercel Node Functions；少量原生 API 处理器 | 不依赖常驻 Fastify 进程或本地可写工作目录 |
| 校验 | TypeScript＋既有共享校验模式；复杂 JSON Schema 可复用现有 AJV | 不同时引入多套同功能校验库 |
| 验证 | 既有 Vitest / Playwright 与必要类型检查 | 聚焦纯逻辑、关键交互和真实服务证据 |
| 状态 | 浏览器当前场景/录音/轨迹；HMAC 会话授权 | 无项目数据库；无跨请求等待结果的内存 Map |

默认复用现有栈。若已有 Next.js 试用壳已稳定运行，可继续使用，记录等价接口和路径映射；不为回到本方案的目录而再迁移一次。

## 3. 端到端架构与执行权

~~~mermaid
flowchart TD
    P["同源预览：指针与实例"] --> B["浏览器：一轮证据包"]
    M["麦克风：PCM与音频帧"] --> B
    M --> A["Agora：实时连接与转录"]
    B --> S["Vercel：词时间、意图与绑定"]
    S --> G{"目标与场景版本有效？"}
    G -->|是| E["原子应用场景操作"]
    G -->|不明确| C["候选高亮与澄清"]
~~~

### 3.1 主链路

1. 浏览器申请会话，服务端签发短期 RTC Token、创建专属 Agora Agent 并返回带签名的会话句柄。
2. 浏览器取得麦克风轨道，用于 Agora 实时连接，同时从同源轨道读取本地音频。指针事件在预览产生时记录。
3. 单一 TurnCoordinator 管理本地 VAD、手动结束、远端字幕和超时，形成唯一轮次。
4. 轮次封口后，浏览器一次上传 WAV、音频元数据、指针历史、场景快照和 sceneVersion。
5. 同一请求内完成词时间识别、中文指代跨度映射、结构化意图解析和目标绑定。
6. 返回可执行计划或澄清结果。浏览器再验证轮次、目标及场景版本，原子应用并生成回执。
7. 展示实际执行回执。首版不播放Agent自动语音，语音确认作为后续能力处理。

### 3.2 唯一修改入口

浏览器的 `applyEditPlan` 是唯一修改入口。旧 `submit_edit`、助手字幕里的动作、自动工具调用不能绕过它。

System Prompt 只辅助控制回复，不构成执行保证。首版默认不播放Agent下行语音，只展示用户转录及本地执行回执；旧助手动作不执行。即使MLLM产生了回复，也不能展示成「修改已完成」。语音确认不属于首版验收，后续需要时再实现可验证的确认通道。

### 3.3 为什么首版不选 Custom LLM SSE 主控

Agora 的 Custom LLM 请求不会自动带上浏览器本地 PCM 和指针轨迹。浏览器上传与 Agora 请求可能乱序、落在不同函数实例。HMAC 句柄只解决授权，不提供共享的轮次数据。[S8]

首版使用自包含 `/api/align-and-edit` 请求，避免新增共享队列、临时数据库和等待协议。确需改为 Custom LLM 主控时，必须写清轮次关联、共享存储、等待/取消和结果返回机制，并按重大路线变化处理。

## 4. M0：能力探测门禁

先用最小探针获取真实消息与音频，输出 `docs/evidence/capability-probe.md` 和脱敏样例。不得仅凭 SDK 名称、字幕效果或 AI 说法选择方案。

必须回答：

1. 提供的是哪种 Agora 服务、模型供应商、模型 ID 和账号能力？
2. 原始用户转录有哪些字段？接收时间、片段时间与词时间分别是什么？
3. 单位、时钟原点、partial/final 语义、重发和修订规则能否证实？
4. 词时间接口能否通过提供的账号调用？中文「这个」「这里」怎样切分？
5. 声学时间是否相对上传音频起点？能否通过有已知停顿的录音验证？
6. 实测请求耗时和词时间与人工标注差异是多少？未知项有哪些？

### 4.1 时间供应商决策

- 若当前 Agora 用户转录路径确实提供可用词时间，验证其时钟映射后可直接采用。
- 否则使用本地录音＋独立词时间接口。首版只实现一个实际可调用的 provider；统一适配器接口为以后替换保留边界。
- 没有可用词时间时，记录能力阻塞或明确采用近似/澄清方案；不得把到达时间伪装成精确声学时间。
- 需要额外付费服务、额外凭据或超出提供权限时，由 Main 准备具体替代方案与影响后交人决策。

### 4.2 当前可验证的候选接口

Google 官方当前提供 `gemini-3.5-transcribe`。Interactions API 的 verbatim 模式可申请 word 时间；响应中的 `word_info` 带 `start_offset/end_offset`，是类似 `0.100s` 的时长字符串，需转换单位。启用词时间可能影响识别准确率；账号、中文短句和时延仍由 M0 实测。[S1]

OpenAI `whisper-1` 可作为账号允许时的条件候选，需要 `verbose_json` 和 word 粒度，结果 `words[].start/end` 使用秒。当前官方文档已标记弃用及2027-02-26计划关闭，不能把它写成永久兜底；使用前复核账号与迁移信息。[S4]

不把某一家接口的 `timestamp_granularities` 原样传给所有模型，不假定兼容端点具备同样能力。

## 5. 时间与音频契约

### 5.1 四类时间

- `pointerTimeMs`：事件在预览产生时的页面单调时间，经映射归一到宿主页。
- `audioFrame` / `audioContextTime`：AudioContext 处理的采样帧与音频时间。
- `wordOffsetMs`：词相对实际上传音频起点的偏移。
- `receivedAtMs`：本机收到供应商消息的时间，只用于传输/处理延迟观测。

iframe 的 `performance.now()` 和父页面不能不加说明直接混用。携带各自 `timeOrigin`，转换到宿主页时间轴；验证 source/origin，保留事件产生时间而不是 postMessage 接收时间。[S5]

### 5.2 音频到页面的映射

AudioWorklet 的 frame/currentTime 属于音频时钟；收到 worklet 消息时再打时间戳会加入调度延迟。`getOutputTimestamp()` 描述输出设备播放，不是麦克风硬件采集时间。[S6]

首版可使用明确标注为估计的映射：

1. Worklet 为块记录起始 frame、帧数及实际 sampleRate。
2. 主线程采样 `performance.now()` 前后值与 `AudioContext.currentTime`，保存成对锚点及采样区间。
3. 在 context 连续 running 的区间拟合 frame→页面时间的线性映射；记录量化、采样区间和拟合残差。
4. 采集/DSP 延迟单独记录为已测估计或未知，不把拟合残差当成全部误差。
5. suspend、resume、输入设备变化或帧不连续时建立新 epoch；首版取消受影响轮次并提示重说。

归一后的词时间为：

`sourceWordFrame = sourceStartFrame + correctedWordOffsetMs × sourceSampleRate / 1000`  
`wordTimeMs = mapFrame(sourceWordFrame) + captureOffsetMs（已测时）`

`correctedWordOffsetMs`是在上传音频词偏移上加适用的重采样延迟修正；不重采样时修正为已知0。`captureOffsetMs`是有符号的加法修正量。任一修正未知时保留null及估计状态，不能将null报告为已知零误差。无法得到可信总误差时，报告各项已知/未知限制，不宣称「彻底消除时间误差」。

### 5.3 采集与分句

- 复用 Agora 麦克风的 MediaStreamTrack 接入 AudioWorklet；M0/M2 验证兼容性与输入处理。
- 默认按实际 AudioContext 采样率导出单声道 PCM16 WAV。若供应商要求16kHz，必须实际重采样，不能只改 WAV 文件头。[S7]
- 采用有限环形缓冲，保留发声前片段。VAD 只负责找到发话边界，不能给出词时间。
- 本地 VAD 封口是首版主触发；远端 `final` 更新字幕信息，未经语义验证不能独立再次提交本轮。
- 同一轮只能封口一次。支持手动结束本句、最大时长和请求取消。
- 音频溢出、静音、截断或采样不连续都产生显式状态，不静默补齐。

数据体积按实际采样率计算。16kHz单声道PCM16为每秒32,000字节，2–6秒约64–192KB，另加容器开销；base64还会增加传输体积。

## 6. 实例、坐标与指针历史

### 6.1 稳定身份

试用场景显式定义 `data-el-id`，例如 `card-a`、`card-b`、`card-c`。React key 与实例 ID 一致。`src`、`cid` 仅作解释元数据。

不能以数组下标或每次 DOM 遍历的 occurrenceIndex 作为长期身份。重排或重渲染后，同一个 ID 仍对应同一个实例。

### 6.2 坐标

- 坐标使用可编辑场景的 CSS 像素坐标。
- 保存 iframe 视口与场景容器之间的变换、滚动、尺寸和 sceneVersion。
- 在空白区域，`elementId = null` 但 `point` 仍有效；离开场景时 `point = null`。
- 第一版仅支持同场景内移动。元素中心对齐目标点；超边界时按尺寸约束中心位置。
- 目标位置转换在采集时完成；应用前重新检查 sceneVersion，避免用旧布局坐标盲改。

### 6.3 采样与候选

- 浏览器实际事件率不保证60Hz。普通坐标更新可按动画帧合并，但所有目标切换、离开与布局变化必须立即记录。
- 保存上述采集层记录，之后再派生候选 episode；不得先删掉短停或飞掠证据。
- 停止移动时，根据进入/离开及轮次边界形成持续区间，不要求靠重复 pointermove 才能发现停留。
- 原始轨迹与候选轨迹分别导出；任何平滑、阈值和合并规则都有 configVersion。
- 重置后开始新的场景版本；旧版本轨迹可以保留为证据，但不能用于新版本操作。

## 7. 共享数据与 API

以下是接口契约，具体运行时校验与实现由 Main 完成。时间单位默认毫秒；文字跨度使用 JavaScript UTF-16 下标并注明转换过程。

~~~ts
type ScenePoint = { x: number; y: number };
type EvidenceMode = "live" | "replay" | "synthetic";

interface PointerSample {
  seq: number;
  timeMs: number;
  sceneVersion: number;
  elementId: string | null;
  point: ScenePoint | null;
  kind: "move" | "enter" | "leave" | "layout";
}

interface AudioClockMap {
  epochId: string;
  slopeMsPerFrame: number;
  offsetMs: number;
  mappingUncertaintyMs: number | null;
  captureOffsetMs: number | null;
  captureUncertaintyMs: number | null;
  method: string;
  status: "estimated" | "calibrated" | "invalid";
}

interface AudioClipMeta {
  clipId: string;
  sourceSampleRate: number;
  sourceStartFrame: number; // 采集AudioContext的epoch帧域
  sourceFrameCount: number;
  encodedSampleRate: number;
  encodedSampleCount: number;
  channels: 1;
  clock: AudioClockMap;
  resamplingMethod: string | null;
  resamplingDelayCorrectionMs: number | null;
  format: "wav-pcm16";
}

interface WordSpan {
  text: string;
  charStart: number;
  charEnd: number;
  startOffsetMs: number | null;
  endOffsetMs: number | null;
  source: "provider-offset" | "estimated" | "missing";
}

interface Mention {
  id: string;
  turnId: string;
  revision: number;
  charStart: number;
  charEnd: number;
  role: "ENTITY" | "LOCATION";
  startTimeMs: number | null;
  uncertaintyMs: number | null;
}

type Target =
  | { kind: "element"; elementId: string }
  | { kind: "location"; point: ScenePoint };

interface BindingEvidence {
  mentionId: string;
  alternatives: Target[];
  reason: string;
  evidenceSeqs: number[];
  score?: number; // 启发式量；不是概率
  margin?: number;
}

type Binding = BindingEvidence & (
  | { status: "resolved"; target: Target }
  | { status: "ambiguous" | "unresolved"; target?: never }
);

type IntentOp =
  | { kind: "set_background"; targetMentionId: string; color: string }
  | { kind: "move_to"; targetMentionId: string; destinationMentionId: string };

interface StructuredIntent {
  operations: IntentOp[];
}

type EditOp =
  | { kind: "set_background"; targetMentionId: string; elementId: string; color: string }
  | { kind: "move_to"; targetMentionId: string; destinationMentionId: string;
      elementId: string; center: ScenePoint };

interface SceneSnapshot {
  version: number;
  width: number;
  height: number;
  elements: Array<{
    id: string; label: string; x: number; y: number;
    width: number; height: number; background: string;
  }>;
}

interface EditPlan {
  planId: string;
  turnId: string;
  revision: number;
  expectedSceneVersion: number;
  status: "ready" | "clarify" | "unresolved";
  intent: StructuredIntent;
  bindings: Binding[];
  operations: EditOp[];
}

interface AlignmentResponse {
  plan: EditPlan;
  rawTranscript: string;
  normalizedTranscript: string;
  words: WordSpan[];
  mentions: Mention[];
  audioClock: AudioClockMap;
  provider: { name: string; model: string; apiRevision: string | null };
  diagnostics: {
    timingRequestMs: number;
    intentRequestMs: number;
    configVersion: string;
    warnings: string[];
    redactedProviderEvents: unknown[];
  };
}
~~~

未重采样时，source/encoded采样率和帧数一致。重采样时分别校验两域，不把编码后的帧号用于原AudioContext时钟映射。原始provider事件先脱敏并限制体积；诊断字段不得包含授权材料。

### 7.1 必须具备的逻辑接口

- `transcribeWithTiming(audio, signal) → { rawTranscript, normalizedTranscript, words, providerMetadata }`：只解析真实字段，缺失时间保持缺失。
- `extractMentions(transcript, words) → Mention[]`：按原文次序处理重复词；中文跨分词的「这」「个」可以组合，保留跨度。
- `parseIntent(transcript, mentionIds, signal) → StructuredIntent`：将动作引用到已有 mentionId；不接受自造 selector、时间或未知操作。
- `resolveMentions(mentions, pointerHistory, scene, config) → Binding[]`：纯函数，供线上与回放复用。
- `compileEditPlan(intent, bindings, scene, turn) → EditPlan`：按已解决的绑定生成操作；每条操作保留来源指代，校验元素/位置角色，不让模型再次改选目标。
- `applyEditPlan(scene, plan, activeTurn) → { nextScene, receipt }`：检查版本、身份、状态和范围，整轮提交或整轮拒绝。

共享逻辑只保留一个实现。服务端绑定与本地回放导入相同纯函数，避免维护两套逐渐分叉的算法。

### 7.2 服务接口

| 路由 | 请求/响应要点 | 失败行为 |
|---|---|---|
| `POST /api/copilot/sessions` | 创建独立会话；返回公开AppID、频道、UID、短期RTC Token、sessionToken、expiry | 未配置503、上游错误502；不返回Mock成功 |
| `POST /api/align-and-edit` | JSON：sessionToken、turnId、revision、WAV base64、AudioClipMeta、指针历史、SceneSnapshot、configVersion | 400格式、401授权、413体积、422不可解析、超时明确返回 |
| `POST /api/copilot/leave` | 验证sessionToken后结束对应Agent；支持页面离开时尽力发送 | 已结束按幂等结果处理，不能结束其他会话 |

成功解析的响应采用AlignmentResponse。诊断字段只包含脱敏内容。HTTP 200也可能返回 `clarify` 或 `unresolved`，客户端按结构化status处理，不将200视为已修改。非ready计划的operations为空，保留intent与候选供澄清。

## 8. 对齐、语义与修改

### 8.1 基线与首版候选

- **A / instant**：使用词起始时间查指针历史，支持元素与位置两种角色。
- **B / bounded-lookback**：保留直接时间命中；找不到明确目标时检查有界历史中的候选，加入停留和冲突证据；无法区分时澄清。

词时间的不确定范围跨越多个合理目标时，应记录歧义。无停顿但时间明确落在某个目标上，仍可使用该目标。

历史候选采用元素进入/离开区间；位置候选采用时间附近的有效场景坐标。窗口内存在多个互相冲突的合理候选时，不强行选最高分。

第一版按指代逐个绑定，允许复用目标或持续悬停片段。多个指代不等于多个不同对象，`K > M` 不能直接判失败。

### 8.2 中文与转录修订

- 稳定文字为本轮语义解析的依据；partial 可以展示，但不直接触发修改。
- 保留原始转录、规范化文本与跨度映射，不使用会删除重复词的 smart 清洗来处理此任务。
- provider 按字或词返回时按顺序映射；无法唯一还原跨度则标记未知，不随意补齐。
- 「这个……这个改红」等自我修正首版可以澄清，不为每个词机械生成一条操作。
- 本地 turnId 独立于供应商 turn_id；保存关联，供应商分包不自动产生新编辑轮次。

### 8.3 增强算法的准入

只有在已有样本显示基础方案存在明确问题时，才添加下列一个或多个机制：

1. 速度、驻留、转向等运动学特征。保留原始记录，进行特征消融，避免固定80ms门槛丢掉真实快指。
2. 非对称时间评分。回看方向、长度及惩罚由开发样本确定。
3. 单调 DP。约束作用于候选片段时间顺序，允许跳过候选、同一实例再次出现、复用持续片段和某次指代弃权。

严格一对一递增匹配不能作为默认规则。总分最优路径也不能强迫每次指代绑定。score/margin 不改名为概率；未经验证不承诺 O(KM) 实现或毫秒级性能。

增强与基线使用相同词时间和输入，最终方案由数据决定。若简单方案已满足本次目标，可停止增加算法复杂度。

### 8.4 状态操作与提交

SceneSnapshot 是渲染真源。预览 bridge 接收经过校验的操作，交给场景 reducer 更新；不直接修改 React 管理节点后期待其永久保留。

允许的颜色先规范化为有限、可解析的CSS颜色值；拒绝URL、表达式及任意样式属性。位置必须是有限数值，并按场景边界规则处理。

应用前检查 activeTurn、revision、expectedSceneVersion、实例存在及所有绑定已解决。同一 planId 只能应用一次；重复回复返回已有回执。重置、撤销、停止会话使旧计划失效。

浏览器去重保证不重复应用；无共享数据库的首版不承诺供应商重复请求绝不计费。服务端不做无限自动重试。

### 8.5 澄清后的闭环

浏览器保留本轮intent、mentions、bindings和expectedSceneVersion。用户点击候选时先检查该候选属于当前轮次和对应指代、角色匹配、场景版本仍有效，再记录用户确认并递增本地revision。使用共享 `compileEditPlan` 重新编译；所有指代解决后通过同一 `applyEditPlan` 原子提交。

这一过程不重新识别音频，不需要新增澄清API。取消、场景变化、过期或开始新轮次使待澄清意图失效；原网络请求的旧revision不得覆盖用户确认。

## 9. 会话、边界与默认配置

### 9.1 无状态会话

会话句柄可使用带版本的HMAC签名，包含 sessionId、agentId、channel、userUid、createdAt、expiresAt 和用途。服务端验证签名、格式、有效期和允许动作；不能接受前端任意传入的agentId来控制会话。

签名句柄不保存指针或转录，也不提供跨请求可变状态。每次对齐所需数据由本次请求完整携带。

每个访问者使用独立频道。任何入口不得复用原 `this.active` 单例作为会话真源。

### 9.2 生命周期

- 用户停止：先阻止新输入和旧计划，停止轨道/退房，并请求远端leave。
- pagehide：尽力用POST beacon发送leave；不把其成功率写成100%。
- RTC Token与会话句柄设置有限有效期；前端到期提示重新开始。
- Agora idle_timeout 必须核实实际语义和允许范围；不能将其误当作用户静音计时器。离开频道后实测远端清理。
- 无人维护的公开试用使用已有平台限流/供应商预算限制；具体可用机制在部署记录中说明，不把本地内存计数当成全局限流。

### 9.3 初始工程限制与实验参数

以下是初始配置，不是测得的最佳参数；修改需记录 configVersion 和依据。

| 配置 | 初始值/规则 | 说明 |
|---|---|---|
| 最大单轮音频 | 12秒，且受实际编码体积限制 | 超出明确结束/提示，不截掉尾部指代 |
| 音频环形缓冲 | 20秒 | 清理时释放；记录真实帧连续性 |
| 指针历史 | 30秒 | 候选使用其中有限窗口 |
| VAD封口静音 | 600ms起步 | 实验参数；单一协调器负责封口 |
| 音频前/后保留 | 200ms / 150ms起步 | 按真实帧边界裁剪并记录 |
| 历史回看 | 1500ms起步 | 可对比300/800/1500/4000ms；不自动改成6秒 |
| 历史停留特征 | 80ms作为初始特征门槛 | 不删除原始短停，不影响明确的瞬时命中 |
| 整体请求体 | 2MiB上限 | 包含base64膨胀；请求前检查 |
| 单个base64前WAV | 最大1.25MiB | 高采样率时缩短允许时长或做经验证的重采样 |
| 服务请求时限 | 转写30秒、意图12秒、内部总预算55秒 | 取消信号逐层传递 |
| Vercel函数 | maxDuration 60秒，客户端65秒 | 部署时检查实际生效；不等于承诺响应60秒才完成 |
| 会话/RTC有效期 | 900秒起步 | 与实际Agora参数单位核对 |

处理状态及时展示。真实响应延迟作为测量项，不承诺固定300ms或所有情况下小于某个未经验证的阈值。

## 10. 目录与改造边界

默认使用独立入口避免载入旧工作台。以下是建议的创建/修改映射；若已有等价实现，Main 记录映射后复用。

| 路径 | 职责 |
|---|---|
| `apps/studio/point-speak.html`、`src/point-speak/main.tsx`、`App.tsx` | 极简宿主页入口与状态展示 |
| `apps/studio/vite.point-speak.config.ts` | 专用生产/开发配置，排除旧App入口 |
| `templates/product-page/point-speak.html`、`src/point-speak.tsx`、`src/PointSpeakPreview.tsx` | 同源受控场景，复用必要外观与组件 |
| `templates/product-page/vite.point-speak.config.ts` | 独立预览构建，base为/preview/ |
| `packages/bridge/src/index.ts`及按责任拆出的模块 | 显式试用选项、身份、指针、场景操作与消息校验 |
| `packages/shared/src/deixis.ts`、`point-speak/resolver.ts` | 契约、运行时验证、唯一的纯对齐逻辑 |
| `apps/studio/src/point-speak/audio/` | Worklet、PCM缓冲、WAV、时钟映射、VAD |
| `apps/studio/src/point-speak/turn-coordinator.ts` | 轮次、修订、取消和执行状态机 |
| `apps/studio/src/point-speak/trace.ts` | 脱敏记录、导出、回放入口 |
| `api/copilot/sessions.ts`、`leave.ts` | 无状态会话与清理 |
| `api/align-and-edit.ts` | 自包含请求编排 |
| `server/point-speak/agora.ts`、`session.ts`、`timing-provider.ts`、`intent.ts` | 非路由的服务端模块：必要Agora逻辑、签名、一个时间provider、语义解析 |
| `scripts/build-point-speak.mjs`、`vercel.json` | 构建组装与部署路由 |
| `playwright.point-speak.config.ts`、相关测试 | 专项生产构建回归 |

不能从新API入口整体导入会写.env、启动资产服务或管理本地工作区的旧服务。可从 `copilot-agora.ts` 抽取/迁移不依赖本地状态的调用逻辑，保留其必要验证。服务端辅助模块放在API路由目录之外，避免误识别成公开端点。

源码标记插件应增加明确的试用build选项，不全局改变其他生产构建。试用显式实例ID是执行依据；data-src可保留为调试信息。

## 11. 构建、环境与命令契约

### 11.1 构建

根目录保留monorepo。`build:point-speak`：

1. 编译试用所需的共享包。
2. 构建预览专用入口，资源base为`/preview/`。
3. 构建Studio专用入口到`dist/point-speak/`。
4. 将预览产物放到`dist/point-speak/preview/`。

宿主页根路由指向专用HTML；iframe使用`/preview/point-speak.html`。明确排除API与资源路径，不能用SPA兜底重写吞掉`/api/*`。服务端函数仍由仓库根的`api/`部署。

Vercel项目根使用仓库根，构建命令为`pnpm build:point-speak`，静态输出`dist/point-speak`。Main 实际验证构建与函数识别后将准确配置写入recipe；不能以本地开发服务器成功替代生产构建验证。[S9]

### 11.2 环境变量

全部长期凭据只在本地服务端环境或Vercel环境变量中配置，不能加`VITE_`或其他公开前缀。

~~~dotenv
# 由部署者填写；公开试用没有配置表单
AGORA_APP_ID=
AGORA_APP_CERTIFICATE=
AGORA_CUSTOMER_ID=
AGORA_CUSTOMER_SECRET=
VOICE_COPILOT_VENDOR=gemini_live
VOICE_COPILOT_MODEL=
SESSION_SIGNING_SECRET=

# M0只启用一个经验证的时间provider
TIMING_PROVIDER=gemini
TIMING_MODEL=gemini-3.5-transcribe
GEMINI_API_KEY=
OPENAI_API_KEY=

# 使用所提供且已验证的文本意图模型；不猜模型ID
INTENT_PROVIDER=
INTENT_MODEL=
INTENT_API_BASE_URL=
INTENT_API_KEY=

# 按部署域名配置来源校验
APP_ORIGIN=
POINT_SPEAK_CONFIG_VERSION=v1
~~~

只填写实际选择路径需要的变量；KEY可按同一供应商的服务端配置复用。模型ID、端点及能力探测结果记录在脱敏配置文件中。启动/探测应列出缺少的变量名，不输出值。

AppID属于公开连接标识；短期RTC Token与会话句柄是客户端运行所需授权材料。长期AppCertificate、管理Secret和模型Key不得返回浏览器。导出日志也必须移除短期授权材料。

### 11.3 Main需要新增并验证的命令

以下是未来脚本契约，当前文档生成没有执行它们。Main在对应任务中实现脚本并保存实际输出。

| 命令 | 责任 |
|---|---|
| `pnpm install --frozen-lockfile` | 以实际仓库lockfile安装；必要新增依赖时正常更新lockfile并记录 |
| `pnpm probe:point-speak` | 检查服务端配置、真实Agora连接和选定词时间接口，输出脱敏报告 |
| `pnpm dev:point-speak` | 通过本地Vercel运行或等价同源方式启动专用入口与API |
| `pnpm typecheck:point-speak` | 检查本次入口、API与共享契约 |
| `pnpm test:point-speak` | 运行相关Vitest逻辑/接口测试 |
| `pnpm build:point-speak` | 生成实际部署产物 |
| `pnpm test:point-speak:e2e` | 对生产构建进行Playwright回归；清楚标记Mock/replay边界 |
| `pnpm replay:point-speak -- --input <trace目录>` | 对固定证据执行A/B纯函数比较 |
| `pnpm check:point-speak` | 类型、相关单测、构建、关键E2E的发布集合 |

部署使用现有Vercel CLI/连接的Git项目。Main先检查CLI版本、登录/项目关联和命令帮助；不编造未经运行的成功命令或发布结果。

## 12. 验证与证据目录

### 12.1 必须覆盖的工程不变量

- 同源组件实例不串用；目标不存在、场景版本过期时不应用。
- 空白位置有效，场景外位置无效；移动和撤销遵守同一坐标语义。
- 重复final、partial修订、重复响应、取消后晚到、重置后旧计划不会重复或错误应用。
- 音频时钟epoch变化、WAV采样率/帧数不一致、词时间缺失不静默成功。
- 两个会话互不干扰，签名过期/篡改不能控制其他Agent。
- 生产入口真正安装bridge，公开构建不包含服务端凭据。

对低风险文案或样式修改不增加机械单测。只为实际行为风险、算法边界和交付门禁编写测试；修复后优先复测相关路径。

### 12.2 真人与回放

五类场景按PRD执行。已有带完整来源的真人音频和同步轨迹可复用；只有录音而没有轨迹，不能伪造为原始边说边指样本。

Main先提供可录制部署、脚本与导出入口。缺少真人输入时，进入最终端到端验收阶段由人完成输入；Main随后整理证据和recipe，最后形成验收结论。这属于最终验收阶段，不增加每任务人工审批。

人工词起始标注以实际音频为依据，可听录音和观察波形，至少自检一次。分歧用区间记录。用同一clip时间轴比较provider偏移与人工标注；音频到页面的映射误差另报。指与说相隔1.5秒并不意味着系统定位误差为1.5秒。

### 12.3 文件建议

~~~text
docs/evidence/
  capability-probe.md
  decisions.md
  experiment-config.json
  trials.csv
  comparison.csv
  runs/<run-id>/
    manifest.json
    input.wav
    pointer.jsonl
    provider-events.redacted.jsonl
    annotations.json
    result.json
    ai-dialogue-excerpt.md
~~~

manifest记录代码SHA、配置版本、模式、模型、时间、测试前意图、实际原话和采集条件。音频及原始对话在作者明确选择导出时保存；公共证据移除凭据与无关个人信息。没有发生某项对话时，不创建伪造摘录。

测量字段至少包括：

- `wordOnsetErrorMs`：预测词起始−人工参考起始。
- `gestureSpeechGapMs`：词起始−明确指定的指针参考时间。
- `bindingOutcome`：正确执行/误改/澄清/未执行。
- `responseLatencyMs`：发话结束到结果或应用，注明结束时刻来源。
- `destinationErrorPx`：移动目标中心与实际中心偏差。
- `clockMappingUncertaintyMs` 与未知的采集误差。

### 12.4 工程门禁与实验结果分别判定

构建、鉴权、实例身份、会话隔离、操作校验、去重、取消以及记录/统计正确性是工程门禁，失败阻断任务。

真实语音误识别、时序误绑定、澄清或未完成是实验结果。完整保留并说明后，可以形成PASS_WITH_NOTES；不要求把所有五类样本修到100%成功。不得通过删样本、改标准答案或放宽工程断言制造通过。

## 13. 三角色串行执行协议

### 13.1 任务与状态

Main按PRD里程碑生成`TASKS.md`。每个任务写清输入、文件边界、输出、验收命令和证据；设置一个活动任务和一个写手。Reviewer/Advisor只读。

状态文件最小字段：

~~~json
{
  "taskId": "T01",
  "status": "in_progress",
  "phase": "implement",
  "reviewRounds": 0,
  "reviewRejections": 0,
  "debugRoundsWithoutRootCause": 0,
  "advisorEvents": [],
  "startedAt": null,
  "lastEvidencePath": null,
  "commitSha": null,
  "pushStatus": "not_started",
  "tokenUsage": {"main": null, "reviewer": null, "advisor": null}
}
~~~

运行状态与原始工具日志放在.gitignore覆盖的工作流目录；需要复现的脱敏结论进入docs/evidence。null表示尚无数据，不伪造token消耗。

### 13.2 通过与阻塞

循环：实现→相关测试→Codex有效审查→修复/复测→自然commit→push→确认远端→下一任务。

审查必须包含审查范围、实质问题、证据与`PASS / PASS_WITH_NOTES / BLOCK`。第5轮仍未通过，保存现场并标记`[!]`；Advisor介入不清零轮次。

审查范围以当前任务和必要集成风险为准，不能不断加入产品功能。第五轮后不能通过换任务名、换Reviewer或重置计数继续相同问题。

### 13.3 Advisor的四个触发

1. TASKS完成后、首次实现前，检查范围和依赖。
2. 同一任务第二次被Reviewer打回后，检查设计偏差。
3. 连续两轮调试未定位根因后，检查假设和最小实验。
4. 全部实现/验证工作与证据整理完成、最终验收包封装前，给出真实终审结论。

第四节点是收尾阶段的终审，不把它设计成「必须先拿到终审才算完成、又必须先完成才能请求终审」的循环依赖。真人证据未取得时必须注明待验证，不出具虚假的真人通过结论。

### 13.4 次数与时间

初始工作流限制：单次CLI/工具动作20分钟，单轮Reviewer或Advisor10分钟，单次根因实验10分钟；网络/进程异常的基础设施重试最多2次。以实际调度器能力配置，超时保存现场，不无限续跑。

完成一个根因实验，必须记录假设、操作、结果与是否定位原因；连续两轮无根因触发Advisor。测试发现的明确Bug按证据修复，不为计数伪造实验。

token只记录，不设硬限额。常规修复、参数实验和等价实现由Main自动推进；额外服务/成本、产品范围变化或核心能力降级才提交人决策，附具体方案和已完成证据。

实际Claude/Codex/Gemini入口在准备阶段确认；不假定某个CLI命令在当前机器可用，不用Main自审冒充其他角色。

## 14. 发布与收尾

- 全部必要工程门禁通过后固定代码和配置；实时测试若有局限，保留结果和说明。
- 使用同一最终commit进行Vercel构建，检查公开访问、麦克风、真实provider、两会话、错误状态和退出。
- 最终代码、recipe和部署来源一致。recipe可使用该版本下的相对源码链接，避免把自身commit哈希写入文件造成循环。
- 交付时使用实际final SHA生成代码和recipe链接；若使用tag，创建后不移动它。
- 保留自然提交，禁止squash和补造历史。测试/审查/推送各自记录结果。
- Main输出PRD规定的逐条验收表、实际Advisor终审结论和未解决问题清单。

## 15. 参考来源

外部能力核验日期：2026-11-30。文档可能更新，M0记录实际使用版本与样例。以下链接是能力依据，不代表本项目已达到相同效果。

- [S1 Gemini音频转写与词时间](https://ai.google.dev/gemini-api/docs/transcribe)
- [S2 Gemini Live接口](https://ai.google.dev/api/live)
- [S3 Agora用户/助手转录结构示例](https://agoraio.zendesk.com/hc/en-us/articles/43777229474836-What-s-the-structure-of-Conversational-AI-transcription)
- [S4 OpenAI Transcriptions API](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create/)
- [S5 MDN performance.now](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now)
- [S6 MDN AudioContext.getOutputTimestamp](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/getOutputTimestamp)
- [S7 Web Audio输入与采样率规范](https://webaudio.github.io/web-audio-api/#MediaStreamAudioSourceNode)
- [S8 Agora Custom LLM集成](https://docs.agora.io/en/ai/platform/build/custom-model-integration/custom-llm)
- [S9 Vercel Vite部署](https://vercel.com/docs/frameworks/frontend/vite)
- [S10 Forma参考代码版本](https://github.com/lucas045057-eng/Forma/tree/4a19c714b7b7ef1cc633b7e9ed90326a4067b037)
