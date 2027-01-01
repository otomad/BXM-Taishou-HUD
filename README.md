<div>
  <h3 align="center">BXM Taishou HUD</h3>

  <p align="center">
    一个简易的直播间抬头显示与播放器
    <br />
    <a href="https://github.com/otomad/BXM-Taishou-HUD/issues">汇报 BUG</a>
    ·
    <a href="https://github.com/otomad/BXM-Taishou-HUD/issues">功能请求</a>
  </p>
</div>

## 关于项目

这个项目是为 **BILIBILI 音 MAD 作者选** 量身定制的，提供了通过两个页面发送和显示信息的功能，输出页用于放入 OBS 中。

### 使用技术

- HTML
- CSS
- JavaScript
- WebSocket

## 开始

使用 NPM 作为包管理器。

### 安装依赖

```sh
npm install
```

### 运行

```sh
npm run dev
```

服务启动后会打开默认浏览器。设置环境变量 `BROWSER=none` 可以关闭自动打开功能。

运行 `npm test` 可检查视频路径、分段读取、切歌、清屏、播放确认和断线重连，无需准备视频文件。

### 使用
1. 准备好文字内容放在 `src/phrases.json` 中，请注意按照格式。
2. 把视频放在 `src/public/videos` 中，文件名格式为 `标题 [注释].mp4`，例如 `【合作】蔚蓝档案学园祭　～嘹亮 基沃托斯三銃奏～【蔚蓝档案三周年】 [BV1tK421k7nL].mp4`。当 `description` 是 BV 号时，播放器按文件名末尾的 `[BV号].mp4` 和 `[BV号].vtt` 匹配，显示标题取自 `text`，可以与本地文件名中的标题不同。其他注释仍按完整文件名匹配。
3. 如需字幕，将字幕文件与视频一起放置在视频文件夹中，目前只支持 vtt 格式，文件名除后缀为 vtt 外保持与视频文件一致即可。从哔哩哔哩下载 vtt 字幕可以使用 [Bilibili CC字幕工具](https://greasyfork.org/zh-CN/scripts/378513-bilibili-cc%E5%AD%97%E5%B9%95%E5%B7%A5%E5%85%B7)。
4. 打开浏览器，进入 http://localhost:2333/control 即可进行控制。
5. 将 http://localhost:2333/obs 放入 OBS 的浏览器源中。

### 黑屏报幕

在作品中加上 `"announcementOnly": true`，控制页会标注【黑屏报幕】。点击发送后，输出页停止上一段音视频，在黑底上依次显示标题、BV 号和投票作者，随后保持黑屏，直到下一条指令。无需准备这条作品的视频或字幕。控制页显示“已开始报幕”表示输出页已显示标题。

### 播放确认

更新后重启服务，刷新控制页和所有 OBS 浏览器源。控制页通过同一条 WebSocket 连接依次发送播放和清屏指令，输出页在视频开始播放或完成清屏后确认。例如，“已开始播放（2/2）”表示两个输出页都已起播。播放失败、输出页断开或 8 秒内未确认时，控制页会显示对应的数量。超时后收到确认仍会更新。

控制页和输出页断线后会自动重连，重试间隔从 1 秒逐步增加到 10 秒。输出页断线时无法立即接收清屏指令。服务运行期间会记住最近一次清屏，输出页重连后只补执行漏掉的清屏，不补播作品。清屏确认数按当前在线输出页统计。旧版 `GET /api/send` 仍可使用，只返回发送时的在线输出页数量。
