# T03 真实浏览器音频链路检查

> 日期：2026-11-30。命令：`pnpm check:browser-audio:point-speak -- --env <服务端 .env> --seconds 16 --out <文件>`。
> 证据模式：**`synthetic`**。假麦克风循环播放 M0 归档的合成中文片段（R1 `synthetic-native.wav`，24 kHz，7.25 s，三句之间各停 500 ms）。浏览器为 Playwright Chromium（HeadlessChrome/158），`--use-fake-device-for-media-stream`。
> 原始结果：[`browser-audio-check/run-1.json`～`run-4.json`](./browser-audio-check/)，由 T03 审查修复后的代码（worklet 断帧拆块、`CapturePipeline` 新开 epoch）重新生成；旧结果已替换。结果不含 App ID、Token 或任何服务端凭据（已逐字扫描，命中 0）。

## 检查内容

页面用 `AgoraRTC.createMicrophoneAudioTrack()` 建立麦克风轨道，取 `getMediaStreamTrack()` 接入 `AudioWorklet`（不再次调用 `getUserMedia`），同时用本地签发的短期 Token 加入一次性频道并发布该轨道。采集块经 `CapturePipeline` 进入 20 s 环形缓冲、能量 VAD 与时钟映射；帧号不连续时新开时钟 epoch（环形缓冲与 VAD 重置）。最后一段语音按上传路径重采样到 16 kHz，然后按试用页顺序释放：停采集 → 取消发布/离开频道 → 关闭轨道。

## 结果（4 次运行）

| 项目 | 结果 |
|---|---|
| `getUserMedia` 调用次数 | 每次 1 次：Agora 与采集共用同一轨道 |
| Agora 加入并发布 | 4/4 `CONNECTED`，耗时 429 / 422 / 310 / 302 ms；离开后 `DISCONNECTED` |
| 释放 | 4/4 `AudioContext` 关闭、轨道 `ended`，页面无错误 |
| 全零采集块 | 4 次均只出现在最开头的连续 8～12 块（假设备起播前；按满块 2048 帧计最多约 0.51 s，Run 4 首块为短块，实际略短），其后无全零块（各次 `silentBlockIndexes`） |
| 采集帧连续性 | 2/4 次在第 1 块后出现一次 +512 帧（约 10.7 ms）的跳变，都位于起播静音段；`CapturePipeline` 均产生 1 次 `epoch-change`。另 2 次无跳变。语音期间 0 次跳变 |
| VAD 分句（静音 600 ms） | 每个 7.25 s 循环得到一段 6.06 s 语音：句间 500 ms 停顿未被误切；循环间约 1.2 s 静音正确封口 |
| 时钟映射 | 每次 64 个锚点，斜率与名义值相差约 4.5×10⁻⁵ 以内（最大 4.50×10⁻⁵）；最大拟合残差 7.1～8.5 ms，映射不确定度 9.8～11.2 ms（headless 下成对读取 `currentTime` 与 `performance.now()` 的抖动）。`captureOffsetMs` 未测，由实现固定为 `null`（运行 JSON 未导出该字段） |
| 16 kHz 重采样耗时 | 6.4 s 语音（48 kHz → 16 kHz）主线程 547～551 ms |

## 结论与后续

- 共享麦克风轨道接入 `AgoraRTC` + `AudioWorklet` 在本环境可用；除起播阶段外未见全零块，释放无冲突。
- 起播时的帧跳变会被识别并新开 epoch，此时尚无语音，不影响轮次；协调器对「任何未完成轮次（采集中、等待结果、等待澄清）遇到 epoch 变化即作废」的规则由单测覆盖（`turn.test.ts`），本次浏览器运行中没有发生在语音期间的跳变，该路径尚无浏览器实例。
- 中文句间 500 ms 停顿不会被 600 ms VAD 切开；更长的思考停顿依赖「说完」按钮兜底，真人停顿表现待最终验收样本。
- 重采样在主线程约 85 ms/秒音频；12 s 上限时按比例外推约 1 s（未实测），会计入响应延迟。T04 若影响交互，改到 Worker 执行。
- 映射不确定度约 10 ms，远小于词时间 100 ms 粒度；真实桌面浏览器与真人设备的数值在最终验收时复测。
- 按 D02（路径 II），线上不启动 MLLM Agent，也不使用 Agora 用户转录；本检查只验证 RTC 上行与本地采集共存。
