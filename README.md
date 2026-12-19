# Gopeed 扩展 — Telegram 消息媒体下载

把 Telegram 消息链接粘进 Gopeed，自动解析出消息里的视频、图片、语音、文档等直链，在文件列表里勾选下载。纯 JavaScript 单文件（goja 运行时），零依赖、无需构建。

## 目录结构

```
gopeed-extension-telegram/
├── manifest.json   # 扩展清单 + 设置项 + onResolve / onStart 两条脚本入口
├── index.js        # onResolve / onStart 全部逻辑
└── README.md
```

## 原理与两种模式

Telegram 对**公开频道**提供了网页嵌入页 `https://t.me/<频道>/<ID>?embed=1&mode=tme`，是服务端渲染的 HTML，里面直接带着媒体直链：

- 视频/圆视频/语音：`<video src="https://cdn4.telesco.pe/file/xxx.mp4?token=...">`、`<audio src="...">`（兼容 `<video><source src="..."></video>`）
- 图片（含相册多图）：`<a class="tgme_widget_message_photo_wrap" style="background-image:url('...')">`
- 文案与时间：`tgme_widget_message_text`、`<time datetime="...">`，用来生成文件名

直链带 `?token=`，去掉 token 会 404，且 token 短效；CDN 返回 `Accept-Ranges: bytes`，支持断点续传与多线程。扩展的 `onStart` 钩子会在下载真正开始前重新抓一次嵌入页、换上新鲜 token，避免解析后久置导致失效（`manifest.json` 中已注册匹配 CDN 域名的 `onStart` 入口；注意 Gopeed 是按**下载任务的直链 URL** 去匹配脚本的，所以匹配规则写的是 CDN 域名而不是 t.me）。

| 模式 | 需要配置 | 能拿到的内容 |
| --- | --- | --- |
| 网页预览 | 无 | 公开频道的视频、语音/音频、图片、相册多图 |
| Bot API（可选） | Bot Token + 转发目标 Chat ID | 追加文档/动画/贴纸、`/c/` 私有频道消息，且带原始文件名与大小 |

Bot 模式的流程：`forwardMessage`（`from_chat_id` 用 `@频道名`，`/c/` 链接转成 `-100` + 数字）拿到消息对象里的 `file_id` → `getFile` → 拼成 `https://api.telegram.org/file/bot<token>/<file_path>` 直链 → 紧接着 `deleteMessage` 把转发副本从目标聊天里删掉（清理失败不影响下载）。官方 Bot API 的 `getFile` 有 **20MB** 限制；自建 `telegram-bot-api` 并以 `--local` 启动、再配一个静态文件服务并把地址填进「本地文件 HTTP 地址」即可解除（见下方「超过 20MB 的文件怎么下」）。

Bot 权限前提：`forwardMessage` 要求 Bot 对源消息有访问权——私有频道/群组里 Bot 必须是成员；公开频道通常需要 Bot 是频道管理员才能读到帖子。文件直链约 1 小时有效，`onStart` 会用保存的 `file_id` 重新 `getFile` 续期。

「自动」模式：公开消息**优先网页预览**（免配置、不转发）；网页预览失败（如文档类消息）或链接是 `/c/` 私有频道时，若填了 Bot Token 和 Chat ID 再走 Bot 模式。

## 安装

**本地调试（推荐先跑这个）**

1. 打开 Gopeed → 扩展页，连续点击「安装」按钮 5 次开启开发者模式；
2. 选择本目录（含 `manifest.json` 的那一层）安装；
3. 新建任务，填入 `https://t.me/<频道>/<消息ID>`，**不要勾选「直接下载」**，正常会在文件列表里看到解析出的媒体。

**发布到 Git 仓库**：把 `manifest.json` 的 `author` 改成自己的标识、`repository.url` 改成仓库地址，推送后在扩展页输入仓库地址即可安装（仓库建议以 `gopeed-extension-` 开头并打 `gopeed-extension` 标签，方便商店收录）。

> 国内网络：t.me、telegram-cdn、api.telegram.org 通常无法直连。在 Gopeed → 设置 → 代理 中配置可用代理，扩展的 `fetch` 请求与文件下载都会走该代理（CLI 下用 `--proxy`）。

## 发布到 GitHub（供他人从 Gopeed 安装）

Gopeed 的扩展系统基于 Git 仓库：把本目录作为仓库根目录推到 GitHub 即可发布，无需构建或上传 zip。

1. 在 GitHub 新建公开仓库，建议命名为 `gopeed-extension-telegram`；
2. 修改 `manifest.json` 里两处占位信息：
   - `"author"`：改成你的 GitHub 用户名/标识；
   - `"repository": { "url": "https://github.com/<你的用户名>/gopeed-extension-telegram" }`（Gopeed 用它检查扩展更新，必须填对）；
3. 把本目录文件推到仓库默认分支：

   ```bash
   git init
   git add .
   git commit -m "feat: telegram media resolve extension 1.0.3"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/gopeed-extension-telegram.git
   git push -u origin main
   ```

4. 在仓库主页 About 右侧齿轮 → Topics 添加 `gopeed-extension`（这样别人能在 GitHub `topic:gopeed-extension` 里搜到）；
5. 他人安装：Gopeed 扩展页输入仓库地址 `https://github.com/<你的用户名>/gopeed-extension-telegram` 即可；
6. 后续更新：改代码并同步提升 `manifest.json` 的 `version`，推到默认分支即可，Gopeed 会按 `repository.url` 检查更新。

> 发布前确认：不要把个人 Bot Token、Chat ID、自建服务器私有地址等填进 `manifest.json` 的默认值或 README。仓库中已附带 MIT `LICENSE` 与 `.gitignore`。

## 支持的链接

- `https://t.me/durov/583`
- `https://t.me/s/durov/583`（频道预览页形式）
- `https://t.me/c/1234567890/583`（私有频道，仅 Bot 模式）
- 带 `?embed=1`、`?single`、`?comment=`、`?thread=` 等参数的链接会自动归一化
- `telegram.me` 域名同样支持

## 设置项

| 设置 | 说明 |
| --- | --- |
| User-Agent | 请求嵌入页的 UA，一般不用改 |
| 解析模式 | 自动（网页优先，失败/私有再 Bot）/ 仅网页预览 / 仅 Bot API |
| Bot Token | @BotFather 获取，留空即纯免登录模式 |
| 转发目标 Chat ID | Bot 模式必填，`forwardMessage` 的目标；可用 @userinfobot 查自己的 ID |
| Bot API 地址 | 自建 `telegram-bot-api` 时填写（如 `http://127.0.0.1:8081`） |
| 本地文件 HTTP 地址 | 自建服务器开了 `--local` 时必填：Bot 数据目录的静态 HTTP 服务地址（如 `http://127.0.0.1:8082`），用于下载超过 20MB 的文件 |
| 同时下载视频缩略图 | 默认关闭，打开后视频会多出一张封面图 |

## 常见问题

- **解析失败/解析不到视频时下载到一个 html 文件？** 1.0.1 及之前版本抛的是普通 `Error`，Gopeed 只会把 `MessageError` 当解析错误展示，普通错误会被忽略并回退成「直接下载原 t.me 链接」，结果就是一个网页 HTML。1.0.2 起所有解析错误都通过 `MessageError` 抛出，会直接显示失败原因，不再生成 html 文件。
- **视频解析不到的原因？** 公开频道的视频帖嵌入页里通常有 `<video src="...mp4?token=...">`，可直接解析（1.0.2 已对多类真实视频帖验证，含带链接预览视频的帖子）。若报错提示「Please open Telegram to view this post」，说明 Telegram 没有对该消息开放网页直链（常见于：频道开启内容保护/受限内容、视频以文件形式发送、消息在私有频道）；这种情况需要配置 Bot Token + Chat ID 走 Bot 模式，且 Bot 需有权限（私有频道/群组为成员，公开频道通常为管理员）。文档、大文件、普通语音卡片也属于只能走 Bot 的情况。
- **旧任务下载失败**：直链 token 短效，隔很久才下载会过期。1.0.2 的 `onStart` 会在开始下载前自动换新 token；若刷新失败，删除任务后重新粘贴链接解析即可。
- **超过 20MB 的文件怎么下？** 官方 Bot API 的 `getFile` 上限是 20MB（所有 Bot 一样，没有别的接口可绕）。要下更大的文件需要在自己电脑上自建 `telegram-bot-api` 并开启 `--local`（解除 20MB 限制），再把它下载到磁盘的文件用静态 HTTP 服务暴露给 Gopeed：
  1. 到 https://my.telegram.org 申请 `api_id` / `api_hash`；
  2. 运行官方 Telegram Bot API Server（需从源码编译或用 Docker 镜像），关键参数：`--local --http-port=8081 --dir=<数据目录>`，并确保该数据目录挂载/位于本机磁盘；
  3. 启动后它会为你的 Bot 建一个子目录（`--dir` 下以机器人 ID 开头，Linux 上形如 `123456:ABC…`，Windows 上冒号会换成 `~`，即 `123456~ABC…`），`getFile` 返回的 `file_path` 就是这个目录里的绝对路径；
  4. 用任意静态 HTTP 服务把这个 Bot 子目录暴露在本机（例如在该目录里执行 `python -m http.server 8082 --bind 127.0.0.1` 或 `npx http-server -p 8082 -a 127.0.0.1`），**只监听 127.0.0.1，不要对公网开放**；
  5. 在扩展设置里填：「Bot API 地址」= `http://127.0.0.1:8081`，「本地文件 HTTP 地址」= `http://127.0.0.1:8082`；
  6. 之后正常解析 `/c/` 链接即可，扩展会把 `getFile` 返回的本地路径自动映射成 `http://127.0.0.1:8082/documents/...` 交给 Gopeed 下载。
  - 注意：`getFile` 首次会等服务器把文件从 Telegram 下载到本地磁盘，大文件可能较慢；下载完成的文件会留在 `--dir` 里，不需要时自行清理。若自建服务器没加 `--local`，仍然受 20MB 限制（会给出明确报错）。
  - 不想自建的话：公开频道的视频/图片可直接用网页预览模式（无此限制）；或者直接在 Telegram 客户端里保存大文件。

## 已知限制

- `/c/` 私有频道仅 Bot 模式可用，且 Bot 需是该聊天成员；受保护内容（禁止转发）无法转发。
- 公开频道的 Bot 模式通常需要 Bot 为频道管理员，否则 `forwardMessage` 会失败。
- 部分公开帖子的网页预览只显示「Please open Telegram to view this post」，此时 Telegram 根本不吐直链，扩展会明确报错而不是空转；文档类消息大多属于这种情况。
- 网页预览对相册是「一条 post 多个 photo_wrap」，能一次列出多图；Bot 模式一次只能转发一条消息，相册只取当前这一条。
- 评论（`?comment=`）、话题、`t.me/+...` 邀请链接、频道主页链接不支持。
- `onStart` 刷新只对通过本扩展解析出的任务有效（依赖扩展 storage 里的来源记录）；若任务解析后隔了很久才开始下载且刷新失败，删除任务重新创建即可。
- 直链刷新依赖 Gopeed 的 `onStart` 钩子能改写任务请求 URL；很旧的版本不支持时只是不刷新（`req.url` 改写无效），重新创建任务即可。

## 调试

日志在 Gopeed 安装目录的 `logs/extension.log`，带 `[author@name]` 前缀；开发者模式安装的扩展才会输出 debug 级别。CLI 可以用：

```bash
gopeed resolve --extension ./gopeed-extension-telegram "https://t.me/durov/583"
```