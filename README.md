# 背单词 · 词光

把任意英语材料变成「逐词高亮跟读」内容，并一键导出竖屏视频。纯前端为主，附带一个零依赖 Node 服务用于链接代理、语音合成和导出文件落盘。

## 功能

### 内容输入
- **网页链接**：通过 `/api/proxy` 抓取并提取正文，解决浏览器跨域
- **本地文件**：`.html`（DOMParser 提取正文）、`.txt` / `.md`、视频、音频
- **纯文字**：直接粘贴英文段落
- 所有来源统一进入左侧内容列表，点开即在阅读区集中展示

### 逐词朗读与对齐
- **纯文字**：调用服务端 Edge 神经语音合成（`/api/tts`），返回真实 MP3 与 Edge 原生 WordBoundary 逐词时间戳，高亮精确到词；支持 5 种音色、倍速、上一词/下一词
- **音视频**：播放导入素材的原声；可配文字稿或 `.srt` / `.vtt` 字幕，也能点「智能对齐」用浏览器端 Whisper（`transformers.js`，`whisper-tiny.en` / `base.en`）转写并生成词级时间轴
- 模型默认从 `hf-mirror.com` 加载，长音频按 25 秒分段、1 秒重叠去重

### 界面自定义
- 背景色、文字色、高亮色自由取色，字号可调
- 预置 7 套护眼配色：豆沙绿、护眼黄、夜间黑、羊皮纸、天蓝、薄荷、经典米黄
- 设置保存在 `localStorage`

### 视频导出
- 选比例（竖屏 9:16 / 横屏 16:9 / 方形 1:1），Canvas 逐帧渲染 + `MediaRecorder` 录制，混流真实音频
- 录完自动 POST 到 `/api/save-export`，保存到项目 `exports/` 目录；导出弹窗内可查看与下载
- 若服务端不可用或直接用 `file://` 打开，自动退回浏览器下载

### 移动端
- ≤900px 侧栏改为抽屉，正文独占全屏；默认导出 1080×1920 竖屏
- 响应式界面按 1920 / 1440 / 1180 / 900 / 520 / 380 断点适配

## 快速开始

需要 Node.js 18+。

```bash
npm install
node server.js
```

打开 <http://localhost:8080>。首次启动内置一段「A cold welcome（新概念英语第二册第 9 课）」示例，点播放即可体验。

手机访问：与电脑连同一 WiFi，打开 `http://<电脑局域网IP>:8080`。

## 项目结构

```
.
├── index.html          主界面（导入区 / 内容列表 / 阅读器 / 设置 / 导出弹窗）
├── assets/
│   ├── style.css       设计令牌、响应式布局、护眼配色
│   └── app.js          导入、时间轴、播放、Whisper 对齐、导出
├── server.js           零依赖静态服务 + /api/proxy + /api/tts + 导出落盘
├── package.json
└── exports/            首次导出时自动创建，已加入 .gitignore
```

## 服务端接口

| 接口 | 说明 |
|---|---|
| `GET /api/proxy?url=xxx` | 代理抓取网页正文 |
| `POST /api/tts` | 调用 Edge 神经语音，返回分段 MP3（base64）与逐词时间戳 |
| `POST /api/save-export?name=xxx.webm` | 流式接收视频并写入 `exports/` |
| `GET /api/exports` | 列出已导出视频 |

## 已知限制

1. **手机端导出视频需要 HTTPS**。`MediaRecorder` / `captureStream` 只在安全上下文（HTTPS 或 localhost）可用。手机走 HTTP 局域网打开时录制会被浏览器禁用；把静态文件部署到任意 HTTPS 托管即可解决。
2. **音视频对齐依赖浏览器解码音轨**。部分 MP4 的 `decodeAudioData` 会失败，此时推荐导入 SRT/VTT 字幕，或粘贴文字稿后按词长估算节奏。
3. **内容与对齐结果只在当前会话内存里**。刷新页面后需重新导入；设置（配色、字号、音色、模型）会持久化。
4. **语音合成依赖微软 Edge 的在线服务**（通过 `msedge-tts`，非官方公开 API），网络不通时纯文字模式会回退到浏览器内置语音，此时无逐词精确时间轴。

## 许可

MIT，见 [LICENSE](LICENSE)。

语音合成由 `msedge-tts`（MIT）提供，浏览器端语音识别由 `@xenova/transformers` 通过 CDN 加载。
