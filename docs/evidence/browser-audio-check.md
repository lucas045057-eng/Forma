# T03 真实浏览器音频链路检查

> 日期：2026-11-30。命令：`node scripts/point-speak/browser-audio-check/run.mjs --env <服务端 .env> --seconds 16 --out <文件>`。
> 证据模式：**`synthetic`**。假麦克风播放 M0 归档的合成中文片段（R1 `synthetic-native.wav`，24 kHz，7.25 s，三句之间各停 500 ms，循环播放）。浏览器为 Playwright Chromium（HeadlessChrome/158），`--use-fake-device-for-media-stream`。
> 原始结果：[`browser-audio-check/run-1.json`～`run-4.json`](./browser-audio-check/)。结果中不含 App ID、Token 或任何服务端凭据（已逐字扫描，命中 0）。

## 检查内容

页面用 `AgoraRTC.createMicrophoneAudioTrack()` 建立麦克风轨道，取 `getMediaStreamTrack()` 接入 `AudioWorklet` 采集（不再次调用 `getUserMedia`）；同时用本地签发的短期 Token 加入一次性频道并发布该轨道。采集块进入 20 s 环形缓冲、能量 VAD 与时钟映射；最后一段语音按上传路径重采样到 16 kHz，然后按试用页的顺序释放：停采集 → 取消发布/离开频道 → 关闭轨道。

## 结果（4 次运行）

| 项目 | 结果 |
|---|---|
| `getUserMedia` 调用次数 | 每次 1 次：Agora 与采集共用同一轨道 |
| Agora 加入并发布 | 4/4 `CONNECTED`，耗时 294 / 407 / 335 / 333 ms；离开后 `DISCONNECTED` |
| 释放 | 4/4 `AudioContext` 关闭、轨道 `ended`，页面无错误 |
| 全零采集块 | 仅出现在开头 9～11 块（约 0.38～0.47 s，假设备起播前）；之后无静音块 |
| 采集帧连续性 | 3/4 次无缺口；第 1 次出现 1 处帧号不连续（该次未记录位置，之后加了位置记录，后 3 次均为 0）。环形缓冲会把缺口报告为 `discontinuity`，按 TechStack §5.2 新开时钟 epoch 并作废当前轮次 |
| VAD 分句（静音 600 ms） | 每个 7.25 s 循环得到一段 6.06 s 语音：句间 500 ms 停顿未被误切；循环间约 1.2 s 静音正确封口 |
| 时钟映射 | 每次 64 个锚点，斜率与名义值相差 ≤ 7.8×10⁻⁵；最大拟合残差 5.7～7.8 ms，映射不确定度 8.4～10.5 ms（headless 下 `currentTime` 与 `performance.now()` 成对读取的抖动）。`captureOffsetMs` 未测，保持 `null` |
| 16 kHz 重采样耗时 | 6.4 s 语音（48 kHz 307 680 帧 → 102 560 样本）主线程 542～555 ms |

## 结论与后续

- 共享麦克风轨道接入 `AgoraRTC` + `AudioWorklet` 在本环境可用，未见静音帧（起播阶段除外）或释放冲突。
- 中文句间 500 ms 停顿不会被 600 ms VAD 切开；更长的思考停顿仍依赖「说完」按钮兜底，真人停顿表现待最终验收样本。
- 重采样在主线程耗时约 85 ms/秒音频；12 s 上限时约 1 s，会计入响应延迟。T04 实现时若影响交互，改到 Worker 中执行。
- 映射不确定度约 10 ms，远小于词时间 100 ms 粒度；真实桌面浏览器与真人设备的数值在最终验收时复测。
- 按 D02（路径 II），线上不启动 MLLM Agent，也不使用 Agora 用户转录；本检查只验证 RTC 上行与本地采集共存。
