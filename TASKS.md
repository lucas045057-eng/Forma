# 边说边指 · TASKS

> 依据：PRD 1.0 / TechStack 1.0（2026-11-30）。分支 `feat/point-speak`，基线 `4a19c714`（工作树 `.worktrees/point-speak`；主工作区 master 的未提交修复不进入本分支）。
> 角色：Claude Opus 5.5（effort medium）= Main（唯一写手）；Codex gpt-6.2-astra（reasoningEffort ultra）= Reviewer（只读，每任务 ≤5 轮）；Gemini 4 Carbon（thought_level high，经 T3 Antigravity）= Advisor（四类节点）。
> 状态：`[ ]` 待办 `[~]` 进行中 `[x]` 已通过并提交/推送 `[!]` 阻塞。运行状态见 `.ai-workflow/state.json`（不入库）。

## 基线记录

- HEAD `4a19c714b7b7ef1cc633b7e9ed90326a4067b037`，与 TechStack 参考提交一致；新分支从干净 HEAD 创建。
- 已有 `apps/studio/src/PointSpeak.tsx` 是旧工作台「点选 + 语音」组件，与本试用无关，不复用为入口。
- 本机无 Vercel CLI、无 Gemini CLI；Codex CLI 可用。Advisor 经 T3 Antigravity 调用。模型由用户于 2026-11-30 指定。

## Advisor 节点 1（2026-11-30，gemini-4-carbon high）：PASS_WITH_NOTES，意见已并入下列任务。

## 任务

### [ ] T01 M0 能力探测
- 输入：服务端 `.env` 已有凭据（Agora 4 项、Gemini Key、OpenAI 兼容意图模型）。线上只保留一个经验证的时间 provider。
- 文件：`scripts/point-speak/probe.mjs`、`package.json`（`probe:point-speak`）、`docs/evidence/capability-probe.md`、`docs/evidence/probe-samples/`（脱敏）。
- 输出：Agora REST 连通与 v2 transcript 字段说明（已验证/未知分列）；选定时间 provider（首选 `gemini-3.5-transcribe` 词时间）的真实调用、单位、中文切分样例；内联 base64 WAV 单次请求（不经 Files 上传）及 `"0.100s"` 单位解析；意图模型优先实测同 Key Gemini 结构化输出，不稳定再测 OpenAI 兼容端点；已知停顿录音的偏移校验（作者真人录音缺失时标 `synthetic` 并列为待验证）。
- 限制：Agora v2 用户转录经 RTC `stream-message` 下发，纯 Node 探针抓不到；T01 只验证 REST/Token/join-leave，原始转录包证据在 T04b 浏览器实测补齐并回填报告。
- 验收：`pnpm probe:point-speak` 实际输出存档；报告不含任何密钥/Token。

### [ ] T02 共享契约与纯对齐逻辑
- 文件：`packages/shared/package.json`（新增子路径 exports）、`packages/shared/src/deixis.ts`（类型 + 运行时校验）、`packages/shared/src/point-speak/{mentions,resolver,plan,apply}.ts`、对应 `*.test.ts`。
- 输出：`extractMentions`（重复词、跨分词「这」「个」、UTF-16 跨度）、`resolveMentions`（A instant / B bounded-lookback，元素与位置角色，歧义→clarify）、`compileEditPlan`、`applyEditPlan`（版本/轮次/重复 planId/颜色白名单/边界约束/原子提交/撤销快照）；澄清闭环 `confirmCandidate`（校验候选属当前轮次与该指代、角色匹配、sceneVersion 未变，递增 revision，用同一 `compileEditPlan` 重编译，不重转写；取消/超时/新轮次/场景变化使其失效，旧 revision 响应不得覆盖）。
- 验收：`pnpm --filter @spatial/shared test`、`typecheck`；覆盖 A→B→A、离开/空白、K>M、版本过期、重复 plan、取消后晚到。

### [ ] T03 受控预览场景与试用 bridge
- 文件：`packages/bridge/package.json`（子路径 exports）、`packages/vite-plugin-source-tag/src/index.ts`（显式试用 build 选项，默认行为不变）、`templates/product-page/point-speak.html`、`src/point-speak.tsx`、`src/PointSpeakPreview.tsx`、`vite.point-speak.config.ts`；`packages/bridge/src/point-speak.ts`（显式试用选项：实例身份、指针采集、场景操作消息、来源校验）。
- 输出：card-a/b/c（同一组件三实例，`data-el-id`，React key 一致）+ 空白落点区；指针 enter/leave/move/layout 记录（事件产生时间 + timeOrigin 换算到宿主页）；场景 reducer 只接受校验后的操作；改背景色后按亮度自动选择可读前景色；空白区与边界约束一致。
- 验收：bridge/场景单测；生产构建产物中存在 `data-el-id` 与 bridge 安装。

### [ ] T04a 音频采集与轮次协调（纯逻辑为主）
- 文件：`apps/studio/src/point-speak/audio/{capture-worklet,ring-buffer,wav,clock-map,vad}.ts`、`apps/studio/src/point-speak/{turn-coordinator,pointer-history,trace}.ts` 及单测。
- 输出：AudioWorklet 帧块（起始 frame/帧数/真实 sampleRate）；有限环形缓冲（20s）；PCM16 WAV（不改头冒充重采样）；frame→页面时间线性映射（estimated、残差、epoch，suspend/设备变化/帧不连续即失效）；VAD 单次封口、最大时长、手动结束、溢出/静音显式状态；指针历史 30s；单轮次状态机（turnId/revision/planId 去重/取消/晚到丢弃/澄清超时）；脱敏 trace 导出。
- 约束：遵守 `apps/studio/src/arch-guard.test.ts`（0 裸 fetch、≤450 行/文件、≤4 useEffect、禁数字 z-index、入口不静态引入 agora SDK）。
- 验收：`pnpm --filter @spatial/studio test`（含 arch-guard）、typecheck。

### [ ] T04b 宿主页 UI 与 Agora 传输
- 文件：`apps/studio/point-speak.html`、`apps/studio/vite.point-speak.config.ts`、`apps/studio/src/point-speak/{main,App,agora-transport,api}.ts(x)`、样式。
- 输出：三元素 + 空白 + 两条示例指令 + 开始按钮；真实连接状态；字幕；处理/澄清（候选高亮、「第二个‘这个’指 A 还是 B？」）/结果回执；撤销/重置/停止；默认收起诊断与脱敏导出；同一麦克风轨道接 Agora + Worklet；**不播放远端音轨、忽略助手消息与动作**；pagehide 用 `sendBeacon`（body 携带 sessionToken）。
- 证据：浏览器实测抓取原始 Agora v2 用户转录包（脱敏）回填 `capability-probe.md`（AC-04）。
- 验收：入口依赖图不含旧工作台 App；arch-guard 通过；studio typecheck/test。

### [ ] T05 无状态服务端与对齐接口
- 文件：`server/point-speak/{session,agora,timing-provider,intent,align}.ts`、`server/point-speak/routes/{sessions,leave,align-and-edit}.ts`（Web Request→Response 处理器）。**不建根 `api/*.ts`**（避免 Vercel 对 `.ts` 后缀与 workspace 导入自动编译失败），由 T06 打包成 Build Output API 函数，映射记录在 `docs/evidence/decisions.md`。
- 输出：HMAC 签名会话（版本/用途/有效期，独立频道）；Agora join/leave（无欢迎语、`transcribe_agent:false`、实测 `output_modalities` 能否仅 text、`idle_timeout` 与会话 TTL 对齐）；leave 兼容 sendBeacon body 与 `APP_ORIGIN` 来源校验；选定 provider 词时间；意图结构化输出 + 运行时校验；align 编排（400/401/413/422/502/503/504）。
- 验收：会话篡改/过期/越权、体积上限、缺凭据 503、provider 字段解析、意图非法输出拒绝等单测。

### [ ] T06 构建组装、本地同源运行与生产 E2E
- 文件：`scripts/point-speak/{build,dev-server}.mjs`（esbuild 打包零外部依赖 `.func/index.mjs`、`.vc-config.json` 含 runtime/maxDuration、`.vercel/output/config.json` 路由不吞 `/api/*`）、根 `package.json` 新增 devDependency `esbuild`、根 `package.json` 脚本（`build/dev/typecheck/test/test:e2e/check:point-speak`）、`playwright.point-speak.config.ts`、`tests/point-speak/*.spec.ts`。
- 输出：`dist/point-speak`（宿主页 + `/preview/`）与函数部署配置；本地同源服务挂载同一处理器；Playwright 用生产构建 + 标注 synthetic 的 Mock 时间/意图验证 SC-01/02 链路、澄清、撤销、重复/晚到、sceneVersion 变更拒绝、录音超限与 epoch 变化；打包函数在无 node_modules 的隔离目录实测 import。
- 验收：`pnpm check:point-speak` 全绿；构建产物扫描无服务端凭据。

### [ ] T07 回放与方案比较工具
- 文件：`scripts/point-speak/replay.mjs`、`docs/evidence/experiment-config.json`、`trials.csv`/`comparison.csv` 模板。
- 输出：读取导出 trace 目录，以相同词时间对 A/B 运行同一纯函数，输出逐例结果。
- 验收：对仓库内 synthetic 样例可复现运行；结果标注模式。

### [ ] T08 部署与交付准备
- 文件：`docs/point-speak/recipe.md`（草稿，未发生的实验不预填）、`docs/evidence/acceptance-checklist.md`、`known-issues.md`、人工测试脚本 `docs/evidence/manual-test-script.md`。
- 输出：Vercel 部署（需人提供账号登录/项目关联与环境变量）；双会话、错误状态、退出实测记录。
- 验收：公开链接无登录可用（AC-01），部署版本与 commit 一致。
- 收尾：最终证据/recipe 提交后，以最终 commit（或固定 tag）**重新部署**并核验部署版本一致（AC-12）。

### 最终验收阶段（人参与）
- 人按测试脚本完成 SC-01～SC-05 真人输入（每类建议 ≥3 次）→ Main 整理证据、A/B 比较、recipe → Advisor 第 4 节点终审 → 验收包。
