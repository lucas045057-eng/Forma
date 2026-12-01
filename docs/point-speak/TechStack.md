# Forma「边说边指」技术方案与工程规范

> 版本：1.1 · 2026-11-30  
> 产品规格：[PRD.md](./PRD.md)  
> 目标：用可观测、可复现的时间链路完成多指代空间绑定，并交付 Vercel 真实公开试用版本。  
> 架构：沿用 React 19 / TypeScript / Vite 7；默认单页同文档直接渲染受控「木间香薰商品页」画布（免除双 Vite 构建与跨 iframe 损耗）；经 M0 实测凭据与 Agora 转录能力后在「路径 I：Agora 主导链路」与「路径 II：16kHz 本地音频 + 词时间旁路（消灭静音僵尸 MLLM）」间二选一锁定；共享纯函数对齐，确定性规则 + 轻量模型低延迟解析意图；浏览器 `applyEditPlan` 唯一原子提交并渲染可视化落点标记。  
> 协作：人主导核心判断、一手文档核查与 `recipe.md`；Claude（Main）单写手实现；Codex（Reviewer）每任务严格 2 轮封顶（`reasoningEffort: high`）聚焦实质缺陷；Gemini（Advisor）按需介入。本文不代表尚未运行的命令或真人实验已经通过。

## 1. 基线、证据与研究修订

### 1.1 代码基线

本方案参考仓库 `lucas045057-eng/Forma` 的提交 `4a19c714b7b7ef1cc633b7e9ed90326a4067b037`。Main 启动时记录实际 HEAD、分支、工作区变更与已有实现。

已核查的基线事实：

- **`templates/product-page`（「木间 · 雪松无火香薰」商品页）具备天然高质感受控改造基础**：模板内原有 3 个共享 `<Button>` 实例（`立即购买`、`收藏香气`、`为重要的人选一份`）、3 张卖点卡片（`01 让呼吸慢下来` / `02 让角落有温度` / `03 让日常有仪式`）、纯 CSS 琥珀瓶商品视觉占位 `Placeholder` 及自然留白区域。剥离 `@spatial/scene-renderer`（Three.js）后，既完整保留 Forma 真实作品质感，又可实现 100% 轻量受控的声明式状态编辑。
- `packages/bridge/src/index.ts` 原用于跨 iframe 悬停高亮与点击上报；既然试用场景本身是受控 React 组件而非不可信第三方任意代码，直接同页挂载画布即可省去跨帧桥接开销。
- `apps/studio/src/voice-copilot-state.ts` 的单一 timestamp 缺失时回退 `Date.now()`，不能直接充当用户词级发声时间。
- `apps/server/src/speech/copilot-service.ts` 使用单进程内存 `this.active` 保存单会话，公开多访客部署必须改为无状态签名会话隔离。
- 同一共享组件可渲染多个实例，源码行列位置（`data-src`）不能替代实例身份（`data-el-id`）。

保留既有代码与真实 Git 历史；无关的重型本地工作台模块不进入试用入口依赖图，不执行整仓清空。

### 1.2 对研究建议与原方案的修订

| 议题 | 本方案决定 |
|---|---|
| Agora 回包到达时间充当词时间 | 不直接等同；区分消息接收时间（`receivedAtMs`）与声学偏移（`wordOffsetMs`），以 M0 实测为准 |
| M0 未跑先锁死唯一旁路架构 | **修正**：第 3 节改为「M0 探测后二选一」结构，实测 Agora 路径与凭据权限后再锁定唯一线上主路 |
| 后台运行“静音僵尸 MLLM Agent” | **废除**：绝不在后台空转被静音且输出丢弃的 MLLM，也绝不让两套 VAD / 两套转录文本在屏幕上打架 |
| 预览画布形态与 iframe 双构建 | **优化**：复用「木间香薰商品页」真实视觉与共享组件，默认同页画布容器直接渲染 + 单 Vite 构建 |
| 指针在元素上时的坐标记录 | **强化**：只要指针在画布内，即使悬停在元素上也必须同时记录有效 `point` 与 `elementId` |
| 旁路 WAV 体积与串行高延迟 | **优化**：若走旁路上传，前端强制真实重采样至 16kHz 单声道 PCM16；受限意图优先用确定性规则 + 极快轻量模型兜底 |
| 词时间减指针顶点等于定位误差 | **修正**：该差值是 `gestureSpeechGapMs`（手势—语音间隔）；定位误差 `wordOnsetErrorMs` 另用独立人工音频标注 |
| 分数换算为 95% 后验概率 | 不采用；`score` / `margin` 仅作启发式排序量 |
| 歧义时默认乐观先改 | 初版不采用；先高亮候选（及可视化落点标记）澄清，确认后不重转写音频直接原子提交 |
| 运动学特征与单调 DP | 保留为有明确失败样本后的增强候选；先跑通简单可测基线 |

## 2. 技术栈

| 层 | 决定 | 约束 |
|---|---|---|
| 运行时 | Node.js 24；pnpm 11（沿用仓库既有 lockfile） | 不顺手全量升级无关依赖 |
| 前端与画布 | React 19、TypeScript、Vite 7；**默认同页画布容器直接渲染受控版「木间香薰商品页」** | 单 Vite 构建输出；剥离 Three.js 重依赖；仅在刻意演示跨帧 `packages/bridge` 改造时选配同源 iframe |
| 音频与实时连接 | Agora Web SDK、共享 `MediaStreamTrack`、Web Audio / `AudioWorklet` | M0/M1 尽早浏览器实测轨道复用与中文停顿 VAD；常驻手动结束本句兜底 |
| 主链路与时间戳 | **M0 探测后二选一**：路径 I（Agora 主导时序）或路径 II（16kHz 本地音频 + 经验证词时间接口） | 线上只维护选定的一条路径；统一纯函数输入契约 |
| 意图解析 | 针对 `set_background` / `move_to` 采用**确定性中文指代规则 + 极快轻量模型兜底** | 按实际可用凭据最小化配置；结构化输出强校验，严禁自造目标或时间 |
| 服务端 | Vercel Functions（原生 `api/` 或经验证的 Build Output API 打包函数） | 无状态，不依赖常驻 Fastify 进程或本地可写磁盘 |
| 状态与会话 | 浏览器管理声明式 `SceneSnapshot`、录音与轨迹；服务端 HMAC 签名会话授权 | 无数据库；禁用进程内单例 `this.active` 共享会话 |
| 验证 | Vitest（纯逻辑与接口契约）+ 关键 Playwright 浏览器回归 | 聚焦核心行为风险与工程门禁，不写凑数样式单测 |

## 3. 端到端架构与主链路二选一

M0 实测凭据权限与 Agora 转录字段后，从以下两条互斥路径中**选定唯一线上主路**（严禁双线混跑或后台挂静音僵尸 Agent），两条路径汇入完全相同的纯函数绑定器与浏览器唯一执行入口：

~~~mermaid
flowchart TD
    P["同页受控画布（木间香薰页）：全量记录 point + elementId"] --> T["浏览器 TurnCoordinator（VAD + 手动结束兜底）"]
    M["麦克风同源轨道"] --> A["Agora RTC 实时通道"]
    M --> W["AudioWorklet 环形缓冲（路径 II 启用）"]
    A --> Gate{"M0 实测锁定唯一主路"}
    W --> Gate
    Gate -->|"路径 I：Agora 具备可用词/流式时序"| R1["单一转录与时序源 + 低延迟意图与纯函数绑定"]
    Gate -->|"路径 II：需独立词时间（停用僵尸 MLLM）"| R2["16kHz WAV 自包含请求 /api/align-and-edit：词时间 + 规则/轻量模型意图 + 纯函数绑定"]
    R1 --> Check{"绑定明确且 sceneVersion 有效？"}
    R2 --> Check
    Check -->|是| Exec["浏览器 applyEditPlan：原子应用 + 可视化落点标记 + 回执（可选触发 Agora /speak 确认）"]
    Check -->|歧义| Clarify["画布高亮候选元素/落点标记 → 点击确认不重转写直接提交"]
~~~

### 3.1 两条候选主路的职责边界（M0 后锁定其一）

#### 路径 I：Agora 主导链路（当 M0 证实 Agora 路径可直接支撑时序对齐时采用）

1. **适用前提**：M0 实测面试方/部署者提供的 Agora 凭据可启用带可用词级时间或可靠流式时序原点的转录（例如级联 ASR 词时间，或经实测验证满足中文双指代区分精度的流式转录事件），且无需旁路重转写。
2. **运行闭环**：浏览器建立独立频道 RTC 会话，Agora 真正承担实时语音接入、单一用户转录/时序输出与必要的语音/状态交互；界面展示与对齐绑定严格共用同一套 Agora 转录源（无第二套转写打架）。封口后结合同页指针历史完成低延迟意图解析与 `resolveMentions` 绑定，返回 `EditPlan` 交由浏览器 `applyEditPlan` 校验执行。

#### 路径 II：本地 16kHz 音频 + 词时间旁路（当 M0 证实需独立词时间接口时采用）

1. **适用前提**：M0 实测当前可用 Agora 配置不返回词级声学偏移，或其到达时间抖动无法可靠区分连续中文指代（如半秒双「这个」）。
2. **消灭僵尸 MLLM 与双源打架**：
   - **绝不在后台空转一个被静音、推理结果全被丢弃的 MLLM Agent**；
   - **绝不让“屏幕上跳动的 Agora 自由转录”与“后台拿去对齐的另一家转写”两套 VAD 切句和两套文本互相冲突**。
   - **Agora 承担真实有效的一步**：根据 M0 对凭据与 REST 接口的实测结果，让 Agora 明确负责真实闭环职责——例如：① 建立真实 RTC 实时音频上行通道与会话状态指示（若开启实时字幕仅作明确标识的发声中状态提示，轮次封口后统一收敛为对齐采用的权威转写文本，且绝不让远端 `final` 独立抢跑提交）；或 ② 在浏览器 `applyEditPlan` 完成真实修改并拿到回执后，调用受控接口（如 Agora Agent `POST /agents/{agentId}/speak`）播报简短准确的完成确认。具体选定方式在 `capability-probe.md` 与 `recipe.md` 中坦诚写明。
3. **运行闭环**：浏览器从同一麦克风轨道经 `AudioWorklet` 截取本轮音频并**强制真实重采样为 16kHz 单声道 PCM16 WAV**，连同 `AudioClipMeta`、同页指针历史与 `SceneSnapshot` 一次发往自包含接口 `/api/align-and-edit`；单次请求内完成词时间转写、中文指代跨度还原、确定性规则/轻量模型意图解析与 `resolveMentions` 绑定，返回 `AlignmentResponse`。

### 3.2 唯一修改入口与回执纪律

无论选定路径 I 还是路径 II，浏览器的 `applyEditPlan` 都是修改画布状态的**唯一入口**。任何模型自由回复、旧版 `submit_edit` 工具调用或未校验消息均不得绕过它修改状态；任何界面成功提示或可选语音确认都必须在 `applyEditPlan` 校验通过并产出真实回执之后才能发出。

### 3.3 为什么不采用无共享状态的 Custom LLM SSE 直接主控执行

Agora 的 Custom LLM 请求不会自动携带浏览器侧的高频指针轨迹与本地音频时钟锚点，且在无状态 Serverless 环境下可能与浏览器上报落入不同函数实例。[S8] 因此页面编辑统一收敛为携带完整上下文的自包含对齐请求与浏览器侧原子执行，不引入跨实例等待队列或外部数据库。

## 4. M0：凭据核实与能力探测门禁

在敲定线上主链路前，由作者主导配合最小探针与一手官方文档核查，输出脱敏的 `docs/evidence/capability-probe.md` 与原始归档样例。严禁仅凭经验猜测或 AI 口头承诺选定架构。

### 4.1 第零步：核实凭据边界（不预设三套独立模型 API）

第一时间清点并实测实际拿到的服务端凭据范围：

1. Agora 凭据（AppID / AppCertificate / REST 鉴权）在当前账号下支持哪些模式（级联 ASR + TTS、`/speak` 播报、或 MLLM 指定 vendor）？
2. 提供的模型 API Key 属于哪家供应商或兼容网关？**同一套 Key 能否同时覆盖词时间转写与轻量意图解析（或配合确定性规则免除独立重型意图模型）**？
3. 严禁在文档或代码中硬编码要求部署者同时准备三套互不相干的付费模型配置（`VOICE_COPILOT_*` + `TIMING_*` + `INTENT_*`）而导致开局卡死。

### 4.2 探测必答问题与早期浏览器验证

1. **服务与权限清单**：实际可用的 Agora 模式、模型供应商、模型 ID 与鉴权方式是什么？
2. **Agora 原始转录实测**：用户转录消息包含哪些真实字段？是否存在词级偏移、片段起止或仅有到达时间？`partial` / `final`、重发与修订规则如何表现？
3. **词时间接口与中文切分**（若需路径 II）：所选词时间接口在 16kHz 单声道 WAV 下如何切分中文「这个」「这里」（按字还是按词）？偏移单位、字符/字节下标语义与已知前导静音校验结果如何？
4. **耗时与瓶颈评估**：词时间转写耗时多少？确定性规则与轻量模型兜底解析 `set_background` / `move_to` 的耗时是多少？
5. **最小浏览器音轨 + VAD 早测（M0/M1 必测）**：
   - 拉取 Agora `IMicrophoneAudioTrack` 底层 `MediaStreamTrack`（或克隆轨）接入 `AudioContext` + `AudioWorklet` 时，实测是否会出现静音帧、采样率跳变或停止会话时的轨道释放冲突；
   - 实测真人说带自然停顿的中文短句（如「这个……改成红色」）时，本地 `600ms` 静音 VAD 是否会误切句，并验证手动「结束本句」按钮/快捷键接管效果。
6. **第 1 分钟起留存 AI 纠错原稿**：探测与核查过程中，凡遇到 AI 给出的参数名、字段结构、时间戳结论或 API 行为与一手官方文档或实测抓包不一致，**当场保存真实对话原稿 + 官方文档链接 + 脱敏抓包证据**至 `docs/evidence/`，作为 `recipe.md` 问题 2 的真实一手素材。

### 4.3 候选接口参考与防踩坑

- **Agora 路径核查**：对照 Agora Conversational AI v2 官方规范核实转录协议字段与 `/speak`、`/leave` 状态码语义（例如重复 `leave` 的冲突响应需精确校验关闭原因，不盲目用宽泛子串匹配）。[S3]
- **Google `gemini-3.5-transcribe`**：Interactions API `verbatim` 模式支持申请 `word` 粒度时间，返回形如 `"0.100s"` 的偏移字符串及 UTF-8 字节下标（需严格换算为 JavaScript UTF-16 字符跨度）；单次内联 16kHz WAV 即可调用。[S1]
- **OpenAI Transcriptions（条件候选）**：仅在提供对应凭据时评估；注意 `whisper-1` 的官方弃用周期说明，不将不同供应商的专属参数盲目混传给兼容网关。[S4]

## 5. 时间、重采样与音频契约

### 5.1 四类时间与同页统一时钟

- `pointerTimeMs`：指针事件在同页画布产生时的 `event.timeStamp` / `performance.now()` 单调时间（毫秒）。**由于默认采用同页画布容器直接渲染，指针事件与音频主线程锚点天然共享同一个页面 `timeOrigin`**，彻底省去跨 iframe 时钟换算与 `postMessage` 排队延迟。（仅当启用备选同源 iframe 时，才携带各自 `performance.timeOrigin` 显式换算。）[S5]
- `audioFrame` / `audioContextTime`：`AudioContext` 原始采样帧号与音频硬件时钟。
- `wordOffsetMs`：词起始相对实际上传音频片段起点的声学偏移（毫秒）。
- `receivedAtMs`：收到上游网络响应或流式包的本机单调时间，仅用于延迟诊断与到达时间基线对照，不冒充声学发声时间。

### 5.2 音频帧到页面单调时间的映射

`AudioWorklet` 处理块的帧号属于音频时钟域；主线程 `onmessage` 收到数据再打时间戳会混入主线程调度抖动，而 `getOutputTimestamp()` 描述的是播放输出而非麦克风采集。[S6] 首版采用显式标注不确定性的线性时钟映射：

1. `AudioWorklet` 为每个输入块记录原始 `sourceSampleRate` 下的起始 `frame` 与帧数。
2. 主线程周期性成对采样 `performance.now()` 前后值与 `AudioContext.currentTime`，在 `running` 连续区间拟合 `sourceFrame → pageTimeMs` 线性映射，记录采样跨度与拟合残差。
3. 硬件采集/DSP 固有延迟若未独立标定，显式记为 `captureOffsetMs: null`（状态 `estimated`），绝不将 `null` 谎报为零误差。
4. 遇到 `AudioContext` 挂起/恢复、麦克风设备切换或帧序号断续时立即递增 `epochId`，当前未完成轮次显式作废并提示重说。

重采样上传时的时钟还原公式（**必须在原始采集帧域换算，严禁把 16kHz 编码帧号直接代入原始时钟斜率**）：

`sourceWordFrame = sourceStartFrame + (wordOffsetMs + (resamplingDelayCorrectionMs ?? 0)) × sourceSampleRate / 1000`  
`wordTimeMs = mapFrame(sourceWordFrame) + (captureOffsetMs ?? 0)`

### 5.3 16kHz 强制重采样、VAD 分句与手动兜底

- **强制 16kHz 单声道 PCM16 编码**（路径 II）：桌面浏览器默认 `AudioContext` 多为 `48kHz`（每秒 96KB，10 秒原始 WAV 即近 1MB，base64 后极易逼近请求体上限并拖慢上传）。前端必须在封口切片后执行**真实抗混叠下采样至 `16000 Hz` 单声道 PCM16 WAV**（16kHz 每秒仅 32KB，2–6 秒仅 64–192KB，10 秒仅约 320KB；严禁只篡改 WAV 头部采样率字段）。[S7]
- **有限环形缓冲**：保留发声前预录片段（如 200ms），防止吞掉句首「这」字起始辅音。
- **单轮协调与中文停顿防误切**：单一 `TurnCoordinator` 管理本轮生命周期，同一 `turnId` 只能封口提交一次。本地 VAD 静音阈值以 `600ms` 为起点，在 M0/M1 用带思考停顿的中文口令实测调优；同时界面常驻**「说完 / 结束本句」按钮与键盘快捷键**，确保用户在长停顿或嘈杂环境下始终能稳定封口。

## 6. 视觉保真场景、全量坐标与指针历史

### 6.1 受控版「木间香薰商品页」与稳定实例身份

试用画布直接沿用 `templates/product-page` 的真实视觉结构与样式（暖米纸面质感、衬线标题、纯 CSS 琥珀瓶香薰占位图），包含两类典型同源多实例组件与自然留白落点区：

- **3 个共享 `<Button>` 实例**：如 `btn-buy`（立即购买）、`btn-save`（收藏香气）、`btn-gift`（为重要的人选一份），底层复用同一 `<Button>` 组件。
- **3 张卖点卡片实例**：`card-01`（01 让呼吸慢下来）、`card-02`（02 让角落有温度）、`card-03`（03 让日常有仪式），底层由同一卡片结构渲染。
- 每个可编辑实例显式绑定稳定 `data-el-id`、一致的 React `key` 以及简洁醒目的角标（如 `A`～`F` 或主测试组 `A/B/C`），确保重渲染、改色或移动后身份绝不漂移。

### 6.2 画布坐标、元素内强制记 `point` 与可视化落点标记

- **画布坐标系**：统一使用画布场景容器内的 CSS 像素坐标（相对容器左上角并计入容器内部滚动偏移，记录容器宽高与 `sceneVersion`）。
- **元素内同步记录 `point`（防丢点硬约束）**：
  - **只要指针位于画布场景容器范围内，无论当前是否悬停在某个可编辑元素上（即无论 `elementId` 是否为 `null`），每条 `move` / `enter` 采样都必须同时写入有效的 `point: { x, y }` 与当时的 `elementId`**；
  - 仅当指针触发 `leave` 移出画布容器边界时，`point` 与 `elementId` 才置为 `null`。这保证了用户说「把 A 挪到 B 旁边 / 这里」且指针压在元素边缘时，位置绑定器仍能精确提取目标点坐标。
- **受控移动与边界钳制**：`move_to` 将目标元素中心对齐到目标 `ScenePoint`（通过受控声明式位移状态应用，避免破坏商品页基础网格导致全页乱跳）；若目标点使元素外框超出画布容器，按元素半宽/半高钳制中心点，同时记录原始请求点与钳制后实际中心。
- **可视化落点标记**：当执行 `move_to` 或因位置/目标歧义进入澄清态时，画布叠加层在目标坐标处短暂渲染清晰的十字准星/脉冲圆点标记（`pointer-events: none`；若发生边界钳制可同时提示实际落点），让评审者在试用时直观判断空间落点是否准确。

### 6.3 指针采样与历史候选保留

- 普通移动坐标可按 `requestAnimationFrame` 节流合并，但**所有元素命中切换（`enter` / `leave`）、移出画布与画布尺寸/布局变化（`layout`）必须立即无损记录**，绝不在采集层预删短暂停留或快速掠过轨迹。
- 指针静止悬停在某元素或某坐标上时，由进入时刻至离开时刻（或轮次封口时刻）自然构成连续停留区间，不依赖持续产生 `pointermove` 事件来识别停留。
- 每次重置或画布布局变化递增 `sceneVersion`；旧版本轨迹仅留作归档证据，不得跨版本直接套用像素坐标修改新场景。

## 7. 共享数据契约与低延迟 API

以下契约集中在 `packages/shared`，供前端画布、服务端接口与离线回放脚本唯一共享。时间统一使用毫秒，字符跨度统一转换为 JavaScript UTF-16 下标：

~~~ts
type ScenePoint = { x: number; y: number };
type EvidenceMode = "live" | "replay" | "synthetic";

interface PointerSample {
  seq: number;
  timeMs: number;
  sceneVersion: number;
  elementId: string | null;
  // 硬约束：只要指针在画布容器内（即使 elementId !== null），point 必须为有效坐标；仅移出画布时为 null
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
  sourceStartFrame: number; // 原始采集 AudioContext 的 epoch 帧域
  sourceFrameCount: number;
  encodedSampleRate: 16000 | number; // 路径 II 强制真实重采样为 16000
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
  text: string;                 // 原文指代词（如「这个」「这里」），便于诊断与澄清文案
  startTimeMs: number | null;   // 页面时间轴上的指代起点（provider 偏移本身，不后移）
  uncertaintyMs: number | null; // 对称半窗：逐字返回取 provider 粒度（M0 实测 100ms），合词内插取整词时长
}

type Target =
  | { kind: "element"; elementId: string }
  | { kind: "location"; point: ScenePoint };

interface BindingEvidence {
  mentionId: string;
  alternatives: Target[];
  reason: string;
  evidenceSeqs: number[];
  score?: number; // 启发式排序量，绝非校准概率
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
  parserSource: "deterministic-rule" | "llm-fallback";
}

type EditOp =
  | { kind: "set_background"; targetMentionId: string; elementId: string; color: string }
  | {
      kind: "move_to";
      targetMentionId: string;
      destinationMentionId: string;
      elementId: string;
      requestedPoint: ScenePoint;
      center: ScenePoint;
      clamped: boolean;
    };

interface SceneSnapshot {
  version: number;
  width: number;
  height: number;
  elements: Array<{
    id: string;
    label: string;
    kind: "button" | "card";
    x: number;
    y: number;
    width: number;
    height: number;
    background: string;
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
  issues: string[];             // 非 ready 时的原因（未用到的指代、角色不符、超出画布等），ready 时为空
}

interface AlignmentResponse {
  plan: EditPlan;
  rawTranscript: string;
  normalizedTranscript: string;
  words: WordSpan[];
  mentions: Mention[];
  audioClock: AudioClockMap | null;
  provider: {
    routeMode: "agora-led" | "local-16k-sidecar";
    timingProvider: string;
    timingModel: string;
    intentParser: string;
  };
  diagnostics: {
    timingRequestMs: number;
    intentRequestMs: number;
    configVersion: string;
    warnings: string[];
    redactedProviderEvents: unknown[];
  };
}
~~~

### 7.1 唯一共享的纯函数与低延迟意图解析接口

- `transcribeWithTiming(audio, signal)`（路径 II 使用，或路径 I 适配 Agora 时序包）：仅映射真实存在的时间字段，缺失保持 `null`。
- `extractMentions(transcript, words) → Mention[]`：按原文顺序提取「这个/那个」（`ENTITY`）与「这里/那里」（`LOCATION`），兼容中文逐字返回（「这」+「个」合并，时间取首字起始偏移），保留精确 UTF-16 跨度。
- `parseIntent(transcript, mentions, signal) → StructuredIntent`：**低延迟双层策略**——对标准受限句式（如「把?这个/那个改成X色」「把?这个/那个挪到/移到这里/那里」及单句多子句组合）优先走毫秒级**确定性语法规则解析**（0 网络耗时、不依赖额外大模型 API）；仅当口语表达超出规则模板且配置了可用轻量模型时，才调用极快小模型生成受限 JSON 并做严格运行时校验，严禁模型自造 `elementId` 或时间戳。
- `resolveMentions(mentions, pointerHistory, scene, config) → Binding[]`：**100% 纯函数**，线上服务与离线同条件回放脚本直接导入同一实现。
- `compileEditPlan(intent, bindings, scene, turn) → EditPlan`：纯函数编译操作、计算边界钳制后的 `center` 与 `requestedPoint`。
- `applyEditPlan(scene, plan, activeTurn) → { nextScene, receipt, landingMarkers }`：浏览器唯一状态提交门禁，校验版本、轮次与 `planId` 幂等去重，产出新快照与可视化落点标记数据。

### 7.2 服务端无状态接口

| 路由 | 职责与入参要点 | 失败与安全边界 |
|---|---|---|
| `POST /api/copilot/sessions` | 校验服务端配置，签发独立频道短期 RTC Token、按选定职责启动必要的 Agora 会话，返回带 HMAC 签名的 `sessionToken` 与过期时间 | 缺凭据返回 `503`、上游失败返回 `502`；绝不静默返回 Mock 成功 |
| `POST /api/align-and-edit` | 校验 `sessionToken`；路径 II 接收 16kHz WAV base64 + `AudioClipMeta` + 指针历史 + `SceneSnapshot`（路径 I 接收已验证的流式时序片段 + 指针历史 + `SceneSnapshot`），返回 `AlignmentResponse` | `400` 参数非法、`401` 令牌无效、`413` 超体积、`422` 无法解析；HTTP 200 下客户端仍须按 `plan.status` 区分执行或澄清 |
| `POST /api/copilot/leave` | 校验 `sessionToken`（兼容 `sendBeacon` 请求体携带）与来源校验后，幂等回收对应 Agora 会话（可选附带 `POST /api/copilot/speak` 仅在收到有效回执摘要时播报短确认） | 已关闭/不存在按幂等成功处理；绝不允许跨会话关闭他人通道 |

## 8. 对齐算法、澄清闭环与修改安全

### 8.1 基线与首版候选（共享同一纯函数）

- **基线 A（`instant`）**：直接用指代词 `startTimeMs` 查询该时刻的指针状态——`ENTITY` 取当时命中的 `elementId`，`LOCATION` 取当时的场景 `point`（即使当时指针恰好在某元素上，因 `PointerSample` 始终记录 `point`，位置坐标依然可用）。
- **候选 B（`bounded-lookback`）**：保留明确的瞬时命中；当瞬时落空（如先指 A 移开后再说「这个」）或处于词时间不确定区间跨越切换边界时，在有界历史窗口（如前向回看 `1500ms` 起步）内检索候选元素进入/离开区间与停留证据；若窗口内存在多个合理冲突候选（如刚从 A 移入 B 或刚匀速划过 A/B/C 无唯一主导目标），返回 `ambiguous` 触发高亮澄清，绝不强行盲猜最高分。
- 支持同一句内同一实例被重复指代（`A → B → A`），不预设指代词数量 `K` 必须小于等于互异元素数 `M`。

### 8.2 中文转写与修订防抖

- 仅以封口后的稳定文本作为本轮意图解析与执行依据；流式 `partial` 仅作实时反馈，绝不直接触发页面修改。
- 禁用会吞掉重复口语指代（「这个……这个改成红色」）的智能去重清洗；出现自我修正歧义时安全进入澄清。

### 8.3 增强算法的准入纪律

仅当真人样本（SC-01～SC-05）证明 `instant` / `bounded-lookback` 存在具体可量化的短板时，才按消融实验评估是否引入速度/转向运动学特征、非对称时间核或单调 DP；若简单方案已稳健满足需求，主动停止堆叠算法复杂度。

### 8.4 无重转写澄清闭环与可视化反馈

浏览器保存当前挂起轮次的 `intent`、`mentions`、`bindings` 与 `expectedSceneVersion`。画布同时高亮待澄清指代的候选元素（或渲染候选位置落点标记）。用户点击某个候选确认时：

1. 校验该候选确实属于当前活跃 `turnId` 对应 `mentionId`、角色一致且 `sceneVersion` 未变；
2. 将该指代绑定更新为 `resolved` 并递增本地 `revision`；
3. 直接在本地调用同一纯函数 `compileEditPlan` 重新生成完整计划，全部指代解决后经同一 `applyEditPlan` 原子提交并展示可视化落点标记与回执——**全程零额外音频上传、零重复转写耗时**。

## 9. 会话隔离、生命周期与工程参数

### 9.1 无状态 HMAC 会话句柄

`sessionToken` 采用服务端密钥 `SESSION_SIGNING_SECRET` 进行带版本号的 HMAC-SHA256 签名，载荷包含 `sessionId`、`agentId`（若启用）、`channel`、`userUid`、`issuedAt`、`expiresAt` 与允许用途。服务端每次校验签名完整性与有效期，前端无法篡改 `agentId` 越权操作其他访客会话。

### 9.2 资源回收双保险

- 前端主动停止或触发 `pagehide` 时，立即冻结本地 `TurnCoordinator`、释放麦克风轨道、退出 RTC 频道并通过请求/Beacon 调用 `/api/copilot/leave`。
- 服务端创建远端 Agora Agent 时配置经实测核实的有限 `idle_timeout` 与短期 Token TTL，确保浏览器崩溃未发出 `leave` 时远端资源仍能自动回收。

### 9.3 初始工程限制与实验参数

以下为 `configVersion: v1` 起步工程值，调整须更新 `configVersion` 并留存对比依据：

| 配置项 | 起步值 / 规则 | 工程目的 |
|---|---|---|
| 旁路上传音频规格 | **强制 16kHz 单声道 PCM16 WAV** | 相比 48kHz 缩小 2/3 体积，10 秒仅约 320KB，显著降低上传与解析延迟 |
| 最大单轮录音时长 | 12 秒（超限显式提示重说，不静默截尾） | 在 16kHz 下原始 WAV 约 384KB，远低于体积红线 |
| 单个 WAV / 总请求体上限 | WAV ≤ 1.25 MiB；JSON 总请求体 ≤ 2 MiB | 发送前与服务端入口双重校验，防 Serverless `413` |
| 音频环形缓冲 / 指针历史 | 音频 20 秒 / 指针 30 秒 | 覆盖说话前预指向，会话结束立即释放 |
| 本地 VAD 静音封口 + 手动兜底 | `600ms` 起步（经中文停顿实测调优）+ 手动结束按钮/快捷键 | 防止「这个……改成红色」被误切句，同时给用户确定性控制权 |
| 音频切分前/后保护垫 | 前保留 `200ms` / 后保留 `150ms` | 保护句首指代词起始辅音与句尾韵母完整 |
| 有界历史回看窗口 | `1500ms` 起步（回放可对比 `300 / 800 / 1500 / 3000ms`） | 解决 SC-04 先指后说，同时控制误纳更早无关轨迹 |
| 意图解析预算 | 确定性规则 `< 5ms`；轻量模型兜底紧凑超时 `8s` | 避免重量级慢速 LLM 把单轮端到端等待拖到 4–6 秒以上 |
| 词时间请求与函数总时限 | 词时间超时 `20s`，函数 `maxDuration: 60s` | 取消信号逐层透传 |
| 会话与 RTC Token 有效期 | `900s`（15 分钟）起步 | 到期明确提示重开会话 |

## 10. 精简目录与单构建边界

砍掉双 Vite 构建与跨 iframe 预览拼接后，代码结构大幅收敛（若服务端采用 Vercel Build Output API 打包零外部依赖函数，在 `docs/evidence/decisions.md` 记录等价路由映射）：

| 路径 | 职责 |
|---|---|
| `apps/studio/point-speak.html`、`src/point-speak/main.tsx`、`App.tsx` | 独立公开试用单页入口（不含旧工作台重模块） |
| `apps/studio/src/point-speak/PointSpeakScene.tsx` | **同页受控版「木间香薰商品页」画布**：复用 `templates/product-page` 的共享 `<Button>`、卖点卡片与纯 CSS 商品视觉，挂载 `data-el-id`、受控改色/位移状态与**可视化落点标记层** |
| `apps/studio/src/point-speak/pointer-tracker.ts` | 同页画布指针采集（画布内元素上与空白处始终同步记录 `point` + `elementId`） |
| `apps/studio/src/point-speak/audio/` | 共享麦克风轨道接入、`AudioWorklet`、16kHz 真实重采样 WAV、同页线性时钟映射、本地 VAD |
| `apps/studio/src/point-speak/turn-coordinator.ts` | 单一轮次封口（VAD + 手动结束）、修订号、无重转写澄清闭环与迟到响应丢弃 |
| `apps/studio/src/point-speak/agora-transport.ts` | Agora RTC 连接与按 M0 二选一锁定的真实职责交互 |
| `apps/studio/src/point-speak/trace.ts` | 脱敏诊断视图与证据导出（JSON + 可选 16kHz WAV/轨迹） |
| `apps/studio/vite.point-speak.config.ts` | **唯一前端生产构建配置**，直接输出到 `dist/point-speak/` |
| `packages/shared/src/deixis.ts`、`src/point-speak/` | 共享数据契约、运行时校验、确定性意图规则与唯一纯函数对齐逻辑（`resolveMentions` / `compileEditPlan` / `applyEditPlan`） |
| `server/point-speak/`（及 `api/` 或打包输出 `.vercel/output/`） | 无状态 HMAC 会话、Agora 服务端控制、选定词时间适配器、轻量意图兜底与 `/api/align-and-edit` 编排 |
| `scripts/point-speak/{probe,build,dev-server,replay}.mjs` | M0 探针、单入口构建与函数打包、本地同源联调服务、离线同条件 A/B 回放比较脚本 |
| `playwright.point-speak.config.ts`、`tests/point-speak/` | 针对生产构建的关键交互与门禁 E2E 回归 |

严禁从新服务端模块导入旧工作台中会读写本地 `.env`、启动 Lux3D 资产任务或操作本地 Git 工作树的模块。

## 11. 构建、按需环境变量与命令契约

### 11.1 单入口精简构建

`pnpm build:point-speak` 只需完成两步确定性构建：

1. 编译 `@spatial/shared`（或由打包器直接类型检查并内联所需共享纯模块）；
2. 单次运行 Vite 构建 `apps/studio/vite.point-speak.config.ts` 输出静态前端至 `dist/point-speak/`（并生成对应 Vercel 函数部署产物，路由规则确保 `/api/*` 绝不被静态资源重写吞掉）。

不再需要二次构建 `templates/product-page` 子站点，也不再需要 `/preview/` 跨目录拷贝与跨帧 `timeOrigin` 对齐。

### 11.2 环境变量（按凭据核实结果最小化启用）

所有密钥仅存于本地服务端 `.env`（已被 `.gitignore` 忽略）或 Vercel 服务端环境变量，**严禁使用 `VITE_` 前缀暴露到前端包**，也**不预设必须同时填写三套独立模型 API**：

~~~dotenv
# 1. 基础必需：Agora 实时连接与无状态会话签名
AGORA_APP_ID=
AGORA_APP_CERTIFICATE=
# 支持 Agora Token 鉴权或 Customer Basic 鉴权（按实际发放凭据二选一或实测配置）
AGORA_CUSTOMER_ID=
AGORA_CUSTOMER_SECRET=
SESSION_SIGNING_SECRET=
APP_ORIGIN=
POINT_SPEAK_CONFIG_VERSION=v1

# 2. 按 M0 实测锁定的主链路按需配置（可复用同一家供应商 Key，无需凑齐三套）
# 若采用路径 II 词时间旁路（如 Gemini 3.5 Transcribe）：
TIMING_PROVIDER=gemini
# TIMING_MODEL 留空即按 provider 取默认值（gemini → gemini-3.5-transcribe，deepgram → nova-3）；切换 provider 时勿保留另一家的模型名
# TIMING_MODEL=gemini-3.5-transcribe
GEMINI_API_KEY=
# 或 Deepgram 预录 REST：
# TIMING_PROVIDER=deepgram
# DEEPGRAM_API_KEY=
# DEEPGRAM_API_BASE_URL=https://api.deepgram.com/v1

# 意图解析默认优先走确定性规则；兜底轻量模型可直接复用上面的同源 Key 或实际提供的兼容端点：
INTENT_PROVIDER=rule-with-llm-fallback
INTENT_MODEL=
INTENT_API_BASE_URL=
INTENT_API_KEY=

# 仅当 M0 选定 Agora 侧特定模型/播报配置时按需填写：
VOICE_COPILOT_VENDOR=
VOICE_COPILOT_MODEL=
~~~

探针与服务启动缺配置时**只打印缺失的变量名与允许枚举值**，任何报错分支严禁原样回显环境变量值或命令行传入的原始未知参数值。

### 11.3 核心验证与运行命令

| 命令 | 职责 |
|---|---|
| `pnpm probe:point-speak` | M0 探测服务端凭据连通性、Agora 路径与词时间/意图表现，生成脱敏报告 |
| `pnpm dev:point-speak` | 本地同源启动单页受控画布与无状态 API 处理器（可用于早期音轨+VAD 实测） |
| `pnpm typecheck:point-speak` | 严格检查共享契约、前端画布与服务端模块类型 |
| `pnpm test:point-speak` | 运行纯函数对齐器、确定性意图规则、重采样/时钟映射与无状态接口单测 |
| `pnpm build:point-speak` | 生成单入口生产静态资源与 Vercel 函数产物，并扫描确认零密钥残留 |
| `pnpm test:point-speak:e2e` | 对生产构建运行关键浏览器回归（多实例隔离、全区域坐标、可视化落点、澄清、撤销、会话隔离） |
| `pnpm replay:point-speak -- --input <trace目录>` | 对固定真人/合成证据运行共享纯函数 `instant` vs `bounded-lookback` 同条件对比 |
| `pnpm check:point-speak` | 发布前一键门禁（类型 + 单测 + 生产构建 + 产物脱敏扫描 + 关键 E2E） |

## 12. 验证、一手纠错留证与证据目录

### 12.1 工程门禁不变量（失败即 `BLOCK`）

- 共享组件多实例独立受控，绝不串改其他同源实例；`sceneVersion` 过期或目标不存在时整轮拒绝。
- 画布内无论在元素上还是留白处均同时记录 `point` 与 `elementId`；移动边界钳制、可视化落点标记与整轮撤销坐标一致。
- 重复事件、重试、取消后迟到响应、重置后旧计划绝不重复或越权应用；澄清点击无需重转写音频即可原位原子提交。
- 16kHz 重采样帧数与原始采集时钟帧域严格区分；`AudioContext` epoch 跳变或词时间缺失绝不静默伪造成功。
- 双访客会话严格隔离；前端构建产物、控制台输出与导出 JSON 零敏感凭据泄漏。

### 12.2 真人测试与指标纪律

真人完成 SC-01～SC-05 采集后，基于导出的 16kHz 录音波形与听感独立标注每次指代词真实声学起始（存在模糊边界时记录区间），在同一音频时间轴计算 `wordOnsetErrorMs`，并与手势异步量 `gestureSpeechGapMs` 严格分列报告。

### 12.3 精简且高含金量的证据目录

~~~text
docs/evidence/
  capability-probe.md          # M0 凭据核实、6 问实测、音轨/VAD 早测与主链路二选一结论
  decisions.md                 # 关键架构与工程折中记录
  ai-factchecks.md             # 从 M0 第 1 分钟起当场留存的 AI 答错原稿 + 一手官方文档链接 + 抓包实证
  experiment-config.json       # 冻结的 configVersion 参数（VAD、回看窗口等）
  trials.csv                   # SC-01～SC-05 真人逐轮测量表（标注 live）
  comparison.csv               # 共享纯函数同条件离线回放逐例对比表（标注 replay）
  verification-summary.md      # 精简合一的 AC-01～AC-14 验收核对与已知局限清单（替代原 3 份繁琐验收包）
  runs/<run-id>/               # 代表性样本脱敏证据包（manifest / 指针轨迹 / 脱敏事件 / 人工标注 / 可选 16kHz WAV）
~~~

## 13. 瘦身版人机协作执行协议

为杜绝流程文档与多轮边缘挑刺喧宾夺主，工作流严格执行以下瘦身规则：

1. **核心判断归人**：M0 查阅一手官方文档与抓包验证、主链路与 Agora 真实职责拍板、挑选最能拉开差距的一组对比方案与 1～2 个代表样本、撰写并定稿 `≤1500` 字 `recipe.md`，全部由作者本人直接主导把控。
2. **Reviewer 审查严格 2 轮封顶（`reasoningEffort: high`）**：Main 完成单个任务实现与自动化门禁自检后，Codex Reviewer 第 1 轮全量抓 P0/P1 实质缺陷（凭据泄漏、构建/类型失败、契约失配、并发/状态机真实 Bug）；第 2 轮仅核对第 1 轮修复与直接回归，禁止脱离「木间香薰受控单页」真实交互构造多条件 DOM 瞬移假想题。第 2 轮剩余尾项由 Main 直接修复并补单测放行，不再发起第 3 轮+。
3. **Advisor 按需轻量介入**：仅在架构路线重大取舍、疑难故障连续两轮未找到根因或最终封版前按需咨询，取消繁琐的机械节点计数。
4. **状态隔离不入库**：轻量进度记在 `TASKS.md`；任何自动化状态缓存（`.ai-workflow/`）必须被 `.gitignore` 忽略，保持业务提交历史干净清晰。

## 14. 发布、Git 历史红线与 `recipe.md` 收尾

- **Git 历史红线**：全程按功能模块自然原子提交，**严禁 squash、严禁补造虚假开发历史、严禁把任何真实 API Key 或 Token 写入任何历史提交**（每次提交前跑脱敏扫描）。
- **三者严格一致**：所有代码、证据与 `recipe.md` 定稿提交后，基于该**最终 commit（或不可变 tag）**执行生产部署至 Vercel，实测线上公开链接无登录直连、双会话隔离、落点标记与离开回收；确保 **Vercel 线上部署版本、提交的 commit/tag 链接、`recipe.md` 及其内部相对源码链接三者 100% 一致**。
- **`recipe.md` 锋利聚焦（正文 ≤1500 字）**：
  - 坦诚交代 M0 实测锁定的主链路与 Agora 真实承担的职责（不包装虚假全栈能力）；
  - 直接引用 `ai-factchecks.md` 中从第 1 分钟起留存的真实 AI 错误对话片段、本人核查的一手官方文档与抓包推翻过程；
  - 方案对比（问题 4）**只聚焦最锋利、最能拉开量化差距的一组方案 + 1～2 个最具区分度的真人样本**把取舍讲透，全量样本与回放数据通过仓库相对链接供评审随时深挖。

## 15. 参考来源

以下一手官方文档用于 M0 与实现核验，具体行为与配额以当前账号实测为准：

- [S1 Gemini 音频转写与词级时间戳文档](https://ai.google.dev/gemini-api/docs/transcribe)
- [S2 Gemini Live API 文档](https://ai.google.dev/api/live)
- [S3 Agora Conversational AI 转录结构与协议说明](https://agoraio.zendesk.com/hc/en-us/articles/43777229474836-What-s-the-structure-of-Conversational-AI-transcription)
- [S4 OpenAI Audio Transcriptions API 文档](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create/)
- [S5 MDN `Performance.now()` 单调时钟规范](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now)
- [S6 MDN `AudioContext.getOutputTimestamp()` 规范](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/getOutputTimestamp)
- [S7 W3C Web Audio API `MediaStreamAudioSourceNode` 与采样率规范](https://webaudio.github.io/web-audio-api/#MediaStreamAudioSourceNode)
- [S8 Agora Conversational AI Custom LLM 集成文档](https://docs.agora.io/en/ai/platform/build/custom-model-integration/custom-llm)
- [S9 Vercel Vite 部署与 Functions 文档](https://vercel.com/docs/frameworks/frontend/vite)
- [S10 Forma 基线仓库参考提交 `4a19c714`](https://github.com/lucas045057-eng/Forma/tree/4a19c714b7b7ef1cc633b7e9ed90326a4067b037)
