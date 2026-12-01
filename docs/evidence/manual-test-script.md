# T06 Vercel 部署、真人五场景实测与同条件回放操作脚本

> **适用阶段**：T05 已合并并放行后，由作者按本脚本完成 **T06 真人实测、人工词起始标注、同条件对比与 ≤1500 字 `recipe.md` 交付**。
> **严禁事项**：不得将 `docs/evidence/synthetic-replay-sample/` 或 `--synthetic-e2e` 产出的合成记录充当真人实测证据；每条真人样本必须保留真实语音与真实指针导出。

---

## 1. Vercel 生产部署（Vercel Build Output API v3）

项目根目录已配置 `pnpm build:point-speak`，执行后会在 `.vercel/output/` 生成完整 **Build Output API v3** 产物：
- `.vercel/output/static/`：单入口静态前端（`dist/point-speak` 复制产物，首屏不含 `@spatial/scene-renderer`，懒加载 `agora-rtc-sdk-ng`）
- `.vercel/output/config.json`：显式路由，确保 `/api/*` 绝不被静态 fallback 吞掉
- `.vercel/output/functions/api/copilot/sessions.func/`
- `.vercel/output/functions/api/copilot/leave.func/`
- `.vercel/output/functions/api/align-and-edit.func/`

### 1.1 配置 Vercel 环境变量（Production & Preview）

| 变量名 | 必填 | 说明 |
|---|---|---|
| `AGORA_APP_ID` | 是 | 声网 App ID（32 位十六进制字符串） |
| `AGORA_APP_CERTIFICATE` | 是 | 声网 App Certificate（32 位十六进制字符串；开启主证书后有效） |
| `SESSION_SIGNING_SECRET` | 是 | ≥32 字符随机密钥，用于签名/验签 `pst1.*` 无状态会话令牌 |
| `GEMINI_API_KEY` | `TIMING_PROVIDER=gemini` 时必填 | 具备 `gemini-3.5-transcribe` Interactions API 权限的 API Key |
| `DEEPGRAM_API_KEY` | `TIMING_PROVIDER=deepgram` 时必填 | Deepgram API Key（预录 REST `/v1/listen`）；缺失时 `/api/align-and-edit` 返回 `503 NOT_CONFIGURED` |
| `DEEPGRAM_API_BASE_URL` | 可选 | 默认 `https://api.deepgram.com/v1` |
| `APP_ORIGIN` | **是** | 允许访问 `/api/*` 的完整源站（含协议与域名，逗号分隔多个预览域，例如 `https://your-app.vercel.app`）；缺失或格式非法会 fail-closed 返回 `503 NOT_CONFIGURED` |
| `TIMING_PROVIDER` | 建议显式 | `gemini`（默认）或 `deepgram` |
| `TIMING_MODEL` | 可选 | 未设置时随 provider：`gemini` → `gemini-3.5-transcribe`，`deepgram` → `nova-3`；切换 provider 时请删除或同步修改此项 |
| `INTENT_PROVIDER` | 建议显式 | `rule-with-llm-fallback`（默认：确定性中文规则 `<1ms` 优先，未命中时再走兜底） |
| `INTENT_API_BASE_URL` / `INTENT_API_KEY` / `INTENT_MODEL` | 可选 | OpenAI 兼容意图兜底端点（例如 `gpt-6.1-sol`）；未单独配置时会回退读取 `CODING_AGENT_*` |
| `POINT_SPEAK_CONFIG_VERSION` | 可选 | 默认 `v1`，应与前端 `VITE_POINT_SPEAK_CONFIG_VERSION` 及 `docs/evidence/experiment-config.json` 保持一致 |

> 注意：线上生产环境**切勿**将 `GEMINI_API_BASE_URL` 指向回环地址（仅允许默认官方域名）。

### 1.2 触发部署与免登录门禁自检

```bash
# 本地先核验一次完整 构建 + 静态扫描 + 隔离包 smoke check + 合成 E2E
pnpm check:point-speak

# 方式 A（Vercel CLI prebuilt 部署）：
vercel build --prod && vercel deploy --prebuilt --prod
# 或若本地脚本已通过 Build Output API v3 构建完成：
vercel deploy --prebuilt --prod

# 方式 B（Vercel Git 集成，仓库根已提供 `vercel.json`）：
# vercel.json 已预设 installCommand: "pnpm install --frozen-lockfile"、
# buildCommand: "pnpm build:point-speak" 与 outputDirectory: ".vercel/output"
```

部署完成后，先在隐私模式/无账号环境下核验：
1. **跨源保护**：`curl -i -X POST https://<your-domain>/api/copilot/sessions -H "Origin: https://evil.example.com"` 必须返回 `403 FORBIDDEN_ORIGIN`。
2. **双访客会话隔离**：同时打开两个无痕浏览器窗口点击「开始（允许麦克风）」，确认两窗均显示「已连接 · RTC connected」，DevTools Network 中 `/api/copilot/sessions` 返回不同的 `channel`（均以 `ps_` 开头）与不同的 `pst1.*` `sessionToken`；关闭窗口 1 的「停止」不影响窗口 2 保持在线。
3. **浏览器控制台与导出 JSON 核验**：打开一轮的「诊断」面板导出脱敏 JSON，检索 `pst1.`、`007`、`AIza`、`key=`，命中必须为 `0`。

---

## 2. 真人五场景实测录屏与导出清单（SC-01 ~ SC-05）

准备工作：
- 准备安静室内环境，关闭外部音响回声，使用常用麦克风。
- 在桌面新建工作目录（勿提交原始带隐私音频的大 JSON 进无关目录；脱敏分析结果沉淀至 `docs/evidence/`），例如 `traces/live-run-1/`。
- **每轮开口前**先口头或笔记写下当轮 `intentBeforeTest`（事前意图，**不得事后修改或凑数**）。
- **开启作者导出开关**：展开页面底部「诊断」，勾选 **「导出包含 16 kHz 录音（作者测试）」** 与 **「导出完整指针历史（作者测试）」**（否则仅导出轮次窗口指针，无法保存回放与人工声学标注用的 16 kHz WAV）。

### 测试矩阵

| 场景编号 | 实验目的 | 鼠标指点动作（指针必须真实停留在画布） | 真人标准口述 | 收尾方式 | 预期行为与关键记录 |
|---|---|---|---|---|---|
| **SC-01** | 边指边说同句双指代 + 同组件三实例颜色隔离 | 在讲话前或刚起音时指向按钮 **A**（停留 ≥300ms），说完前半句前顺滑移到按钮 **B**（停留 ≥300ms），全程不碰 **C** | 「这个改成红色，这个改成蓝色」 | 自动静音 1000ms 封存，或讲完立刻按 `Enter` /「说完」 | **A** 变为红 `#d64541`，**B** 变为蓝 `#2f6fd6`，第 3 个同款按钮 **C** 保持原棕 `#756044`；导出为 `sc01.json` |
| **SC-02** | 混合 `ENTITY + LOCATION` 移动 + 可视化落点标记 + 整轮撤销 | 先指着目标按钮（如 **A** 或 **C**），讲到「挪到这里」前把鼠标移到右侧**留白区**某点并停住 | 「把这个挪到这里」 | 自动 VAD 或手动封存 | 按钮中心移动到目标落点，界面显示虚线十字落点标记；记录目标坐标，再点击「撤销上一轮」核验坐标还原；导出为 `sc02.json` |
| **SC-03** | **说话很快**：两个「这个」的词起始只隔约半秒（快说双指代，PRD §5 SC-03） | 开口时指针已停在按钮 **A**，说完第一个「这个」后**立刻**快切到按钮 **B**（A→B 切换在约 0.3–0.5s 内完成），全程不碰 **C** | 「这个红，这个蓝」或「这个改成红色，这个改成蓝色」，两个「这个」之间不刻意停顿（目标词起始间隔约 500ms） | 同上 | **A** 变红、**B** 变蓝、**C** 不变；两次指代不合并、不漏绑、不串改。实测记录须写下**人工声学标注的两次「这个」词起始时间及实际间隔毫秒数**（目标分组 `400–650 ms`，超出区间的样本照常保留并单独分组，不改原话/录音），以及转写是否丢了中间标点（如输出「这个红这个蓝」）；导出为 `sc03.json` |
| **SC-04** | **先离开发言**：指完立刻把鼠标移到空白区再开口说 | 指向按钮 **A** 停留 ~400ms，**移走鼠标到空白区**，停顿 ~200–400ms 后再开口说完整句子（全句期间鼠标都在空白区） | 「这个改成红色」 | 同上 | 验证在线 `bounded-lookback` 成功绑定 **A**（在 `1500ms` 窗口内找回）；后续离线回放时 Baseline A（`instant`）应判 `unresolved`；导出为 `sc04.json` |
| **SC-05** | **快扫多候选消歧**：快速扫过多个元素后才说或停留相近，且边界未形成 2× 优势 | 用正常节奏依次扫过 **A**（~250ms）→ **B**（~250ms）→ **C** / 空白区 后说出指令，刻意不让某一个元素占压倒性停留 | 「这个改成红色」 | 同上 | 在线端**不瞎猜最后一个**，触发澄清条「需要你确认指代」并高亮多个候选；点击其中正确候选后仅局部确认执行、DevTools Network 中**无第二次 `/api/align-and-edit` 请求**；导出为 `sc05.json` |

> 建议每个场景至少采集 **2–3 轮**（含自然语速与略快语速），若某轮出现转写错字、VAD 提前截断或超时等失败情况，**严禁删档或只挑成功样本**：一并导出保存并如实计入 `trials.csv` 的失败/退化统计。

---

## 3. 人工声学标注 & 指标严格分离（`docs/evidence/trials.csv`）

### 3.1 从导出 JSON 提取 16 kHz WAV 做独立人工标定

1. 从导出的每份 JSON（例如 `sc01.json`）读取 `audioWavBase64`（若导出为 base64）还原为 `.wav` 文件（可使用 Audacity、Praat 或浏览器音频波形工具打开）：
   ```bash
   node -e "
     const fs = require('node:fs');
     const t = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
     fs.writeFileSync(process.argv[1].replace(/\.json$/, '.wav'), Buffer.from(t.audioWavBase64, 'base64'));
   " traces/live-run-1/sc01.json
   ```
2. **人工精标规则**（独立于模型返回结果）：
   - 在声学波形/语谱图上标出每个指示词（「这/那」声母起音位置）相对于 clip 起点的时间偏移 `humanOnsetOffsetMs`，通过 clip 元数据里的 `audio.clock` 换算成页面时间 `humanOnsetPageMs`（或与 `alignment.mentions[i].startTimeMs` 在同一 page-time / clip-offset 坐标系对比）。
   - 记录模型给出的词起音与人工精标起音之差：
     - `wordOnsetErrorMs = providerWordStartPageMs - humanOnsetPageMs`（**模型误差**，反映 `gemini-3.5-transcribe` 100ms 量化精度 + 时钟映射误差）。
   - 记录真实用户最后一个有效指向驻留起点（或进入目标稳定期）与人工口述词起音之间的自然行为差：
     - `gestureSpeechGapMs = humanOnsetPageMs - pointerTargetLastExitOrStayPageMs`（**人机口手时间差**，反映先指后说 / 先说后指的物理行为规律；**不得与 `wordOnsetErrorMs` 混淆或合并**）。

### 3.2 逐条填写 `docs/evidence/trials.csv`

表头固定为：
`runId,caseId,scenario,mode,configVersion,transcript,intentBeforeTest,wordOnsetErrorMs,gestureSpeechGapMs,gestureRefType,bindingOutcome,responseLatencyMs,timingRequestMs,intentRequestMs,destinationErrorPx,clamped,notes`

- `mode`：填 `live`
- `gestureRefType`：如 `concurrent` / `point-before-speech` / `leave-then-speak` / `sweep-ambiguous` / `point-then-move`
- `bindingOutcome`：`applied` / `clarify->applied` / `unresolved` / `failed`
- `destinationErrorPx`：仅 `move_to`（如 SC-02）填像素偏差，其余留空

---

## 4. 离线同条件对比回放（`docs/evidence/comparison.csv`）

将所有真人导出的 `*.json`（确保已勾选导出完整指针与真实 `scene`/`alignment`）放入目录（如 `traces/live-run-1/`），执行与在线端共享同一纯函数 `resolveMentions + compileEditPlan` 的离线回放脚本：

```bash
pnpm replay:point-speak -- --input traces/live-run-1 --config docs/evidence/experiment-config.json --out-csv docs/evidence/comparison.csv
```

核验 `docs/evidence/comparison.csv` 输出列：
- `mode` 列统一为 `replay`（离线对比动作本身）
- `sourceMode` 列保留每条记录采集来源（真人记录应为 `live`，合成回归样本为 `synthetic`）
- 重点观察 Baseline A (`instant`) 与 Candidate B (`bounded-lookback`) 的 `differs=true` 样本（尤其 SC-03/SC-04/SC-05），作为 `recipe.md` 核心对比组。

---

## 5. T06 定稿与最终上线核验清单

- [ ] `docs/evidence/trials.csv` 已汇总 SC-01~SC-05 全部实测轮次（含成功、澄清、未决/失败），严格分列 `wordOnsetErrorMs` 与 `gestureSpeechGapMs`。
- [ ] `docs/evidence/comparison.csv` 已由 `pnpm replay:point-speak` 生成且全部真人对照 `sourceMode=live`。
- [ ] `docs/point-speak/recipe.md` 定稿（严格 **≤ 1500 字**）：
  - 聚焦最锋利的一组对比（Baseline A `instant` vs Candidate B `bounded-lookback` 在 SC-04/SC-05 的实测分化 + 量化/口手差数据）与 1～2 个代表样本；
  - 真实引用 [`docs/evidence/ai-factchecks.md`](./ai-factchecks.md) 中的真实纠错原稿；
  - 附上可公开访问的 Vercel 验证 URL、测试账号状态（无登录要求）、仓库对应 commit/tag 与完整复现命令。
- [ ] 更新 `docs/evidence/verification-summary.md`，记录真人五场景最终验收结论、延时拆解（`timingRequestMs` / `intentRequestMs` / 端到端）、已知局限与安全扫描 0 命中确认。
- [ ] 使用最终定稿的 commit 重新触发 Vercel 生产部署，核验线上版本、`recipe.md` 中所写 commit SHA 及实测页面行为 100% 一致后，在 `TASKS.md` 中将 **T06** 标记为 `[x]`。
