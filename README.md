# Personal Data Hub · 个人数据中枢（教学版）

一套「把散落各处的个人记录汇到一个云开发环境，再统一交给 AI 读取」的参考实现。

它不是一个能直接下载安装的应用，而是**一组自建 Web 应用 + 一个聚合云函数**的完整源码：事项台、学习库、媒体库、追星档案、足迹地图、照片墙、思想集（前端全在 `apps/` 下），外加聊天记录读接口、语音记录同步、阅读数据、MCP 服务（服务端模块），以及把它们串起来的 `/api/ai` 数据目录。源码按真实生产结构给出，但**不含任何真实数据、真实云环境地址和凭据**——你需要接自己的环境才能跑起来。

```
                    ┌──────────── 你的浏览器 ────────────┐
   事项台 PWA  ─┐
   学习库 PWA  ─┼── MisakaAuth（登录 / token / 请求）──┐
   媒体库页面  ─┘                                      │
                                                       ▼
                                        ┌──────────────────────────┐
   微信转发 ──（你自己的采集端）──────▶ │  腾讯云开发 CloudBase     │
                                        │  一个云函数 + 路由表       │
                                        │  /api/ai  数据目录出口     │
                                        └──────────────────────────┘
                                                       │
                                                       ▼
                                            你的 AI（日记 / 工作助手）
```

## 这套设计想解决什么

记录本身不产生价值，**汇总和解读才产生价值**。把数据交给 AI 反复碰撞，才能从「留痕迹」变成「持续对话」。所以架构上做了三件事：

1. **数据源各自简单**：每个应用只管把自己的数据写好，不互相依赖。前端是原生 JS，无构建步骤。
2. **后端只有一个云函数**：`cloudfunctions/api/index.js` 用一张路由表分发所有业务（`/todo/*`、`/learn/*`、`/media/*`、`/chat/*`…），低并发个人使用场景下，一个函数足够，省掉给每个应用单独养一套后端。
3. **统一给 AI 的出口**：`/api/ai` 暴露一份「数据目录」，AI 读一次就知道有哪些数据集、各自怎么调用。新增数据源只需在路由下挂一个路径。

> 这套机制的完整方法论（记录 → 基准 → 回溯 → 审计 → 协同规划）见博客长文：[从记账到 AI 审计](https://misaka10013.cn/p/417914099.html)。

## 应用与模块

### 有前端页面的应用（`apps/`）

| 应用 | 前端 | 云函数 | 主要集合 | 说明 |
|---|---|---|---|---|
| 事项台 | `apps/todo/` | `api/todo.js` | `todo_items`、`todo_meta` | 四清单（收集箱/工作/生活/学习）、四象限、重复任务懒结算、子任务 |
| 学习库 | `apps/learn/` | `api/learn.js`、`api/learn-fsrs.js` | `learn_projects/items/reviews/goals/...` | FSRS 间隔重复调度（`ts-fsrs`），刷题、错题、统计、目标、周复盘 |
| 媒体库 | `apps/media/` | `api/index.js` 的 `/media/*` | `media` | 书/影/番/游条目管理，私密条目逐条 AES-256-GCM 加密 |
| 追星档案 | `apps/people/` | `api/index.js` 的 `/people/*` | `people` | 公众人物档案与写真，层级/地区筛选、搜索；公开读、登录写 |
| 足迹地图 | `apps/map/` | `api/index.js` 的 `/map/*` | `map` | 点位 + Markdown 路书，私密点位与条目一样加密 |
| 照片墙 | `apps/photos/` | `api/index.js` 的 `/photos/*` | `photos` | 云端图库：签名 URL + 缩略图，登录后上传/编辑/排序 |
| 思想集 | `apps/thoughts/` | `api/thoughts.js` 的 `/thoughts/*`、`/ai/thoughts` | `thoughts` | 想法卡片画布 + 有向关系连线；附带 Obsidian 导入脚本 `tools/import_obsidian.py` |

`apps/_lib/` 是所有前端应用共用的库：`auth.js`（登录与请求）、`secrets.js`（WebCrypto 加解密）、`photo-protect.js`（图片混淆与真加密），以及 `vendor/` 里自托管的 marked / viewer。

### 只服务端 / 没有独立页面的模块

| 模块 | 文件 | 路由 | 说明 |
|---|---|---|---|
| 聊天记录（只读） | `api/chat.js` | `/ai/chat` | 两层读取（目录 → 正文）+ 正则检索；**只含读接口，采集端由用户自行实现** |
| 语音记录（同步 + 校对） | `api/vl.js` | `/vl/*`、`/ai/voicelog` | 按会话同步、软删、AI 校对异步任务；数据端是[独立 Android App](https://github.com/misaka10013/voice-logger) |
| 阅读记录 | `api/reading.js` | `/ai/reading` | 阅读时长/设备/时段/高亮只读；数据由 `api/rsync.js` 的 `/rsync/*` 分片同步写入 |
| MCP 服务 | `api/mcp.js` | `/mcp` | 把读目录、读数据、写事项台等做成 MCP 工具（Streamable HTTP，无状态） |
| 云中转 / 历史地图 / AI 补全 | `api/relay.js`、`api/atlas.js`、`api/mediaai.js`、`api/resai.js` | `/relay/*`、`/atlas/*`、`/media/ai*`、`/res/ai*` | 站点工具模块，不装不影响核心应用；用途见各文件头注释 |

> 云函数 `api/index.js` 是总入口：一张路由表（`ROUTE_TABLE`）分发 `/todo/*`、`/learn/*`、`/media/*`、`/ai/*`、`/auth/*` 等全部路由，各业务模块按需 `require`。

## 交给 AI 一键安装

把仓库交给能执行命令的 AI，读根目录的 [`AGENTS.md`](./AGENTS.md)：它会先问清楚四件事（有没有 CloudBase 环境、有没有域名、装哪些应用、主密码），再跑 `install/` 下的脚本完成配置、部署与自检。

```bash
node install/configure.mjs --env-id <环境ID> --apps todo,learn,media --password '<主密码>'
node install/deploy.mjs
node install/verify.mjs --api-base https://<环境ID>.<区域>.app.tcloudbase.com/api --password '<主密码>'
```

装完的导航页在 `apps/index.html`（仓库根目录 `python3 -m http.server 8080` 后打开 `/apps/`）。脚本说明见 [`install/README.md`](./install/README.md)。

## 三步接上你自己的环境（手动）

以下步骤让仓库在自己账号下跑起来。**所有真实值都留给你填，仓库里只有占位符。**

### 1. 建云开发环境

在[腾讯云开发 CloudBase](https://cloud.tencent.com/product/tcb) 建一个环境（按量计费即可，个人用量基本在免费额度内）。建好后你会拿到两个东西：**环境 ID** 和 **HTTP 访问服务的域名**。

### 2. 部署云函数

```bash
cd cloudfunctions/api
npm install                 # 只依赖 @cloudbase/node-sdk
# 用 CloudBase CLI 或控制台把整个 api/ 目录上传为云函数，入口 index.js
# 在云函数环境变量里配置（见 .env.example）：
#   TOKEN_SECRET=你自己随机生成的一串
#   MAIN_PASS_HASH=你的主密码 PBKDF2 哈希（用于登录鉴权）
```

在数据库里建好各模块用到的集合（空集合即可，字段名由代码自行写入）。集合名见上表。

首次使用需要设置主密码哈希：用 `apps/_lib/secrets.js` 的 `deriveKey`/PBKDF2 逻辑对你的密码派生出哈希，写进数据库 `auth_guard` 集合的 `main` 文档（`passHash` 字段），或直接设为云函数环境变量 `MAIN_PASS_HASH`。之后前端用 `/auth/login` 登录、`/auth/ping` 校验、`/auth/passwd` 改密码。

### 3. 改前端 API 地址

每个应用的 `index.html` 在引入 `auth.js` **之前**，加一行指向你自己的后端：

```html
<script>window.MISAKA_API_BASE = 'https://<你的环境ID>.<区域>.app.tcloudbase.com/api';</script>
<script src="../_lib/auth.js"></script>
```

`apps/_lib/auth.js` 里的 `DEFAULT_API_BASE` 是兜底占位值（`YOUR-ENV-ID`），不改它、只设 `window.MISAKA_API_BASE` 即可。媒体库页面除此之外还支持在运行中用 `mediaApiUrl` 覆盖后端地址。

然后用任意静态服务器打开 `apps/<模块>/index.html`（需 HTTPS 或 localhost，`file://` 下 WebCrypto 不可用）。比如：

```bash
python -m http.server 8080
# 浏览器打开 http://localhost:8080/apps/todo/
```

### 关于聊天记录模块

`chat.js` 只提供**读取接口**：数据由你自己的采集端（例如一个收微信合并转发的机器人）写进 `chat_messages` / `chat_talkers` 两个集合，本仓库不含采集端实现——这既是因为它依赖具体的机器人平台，也是为了避免把任何真实对话内容带入仓库。集合的字段结构在 `chat.js` 头部注释和 `/ai/chat` 目录接口里有说明。

### 关于语音记录模块

`vl.js` 只提供**服务端**。数据的产生端是[独立的 Android App](https://github.com/misaka10013/voice-logger)：它在设备上做 VAD 切句 + 本地转写（SenseVoice），只把文字同步上来，**音频不落盘也不上云**。

两套凭证，都存在数据库里而不是环境变量：

| 集合 | 文档 ID | 字段 | 用途 |
|---|---|---|---|
| `vl_writetoken` | `app` | `token` | 写通道：`/vl/sync`、`/vl/delete`、`/vl/proofread`。能删能覆盖，还会花模型额度，所以和读通道分开 |
| `vl_readtoken` | `ai` | `token` | 只读通道 `/ai/voicelog` 的兼容凭据。若你已有站点统一的 `tl_readtoken`，可以不建这一份——读接口优先用统一的那份 |

首次使用：在这两张表里各插一条文档，`token` 填你自己生成的长随机串（代码有长度下限，太短直接判不通过），再把写 token 填进 App 的「云同步」设置里。

存储结构上有个刻意的选择：**按会话一文档，不是按天一文档**。一个会话随时可能被改（改字、改说话人），按天存的话改一句话就要把整天上千句重写一遍，写放大严重且一次失败整天作废；按会话切开后，改哪轮推哪轮。所以 `vl_sessions` 里一个 doc 对应 App 里的一个录音会话。

> ⚠️ `/vl/proofread` 会调用大模型，**产生真实费用**。它跑成后台异步任务（一会话一任务，任务文档存在 `vl_tasks`），不占同步请求的响应时间。

## 数据与隐私边界

这份仓库刻意做了如下处理，请你在二次开发时保持：

- **无任何真实数据**：`examples/` 里的样例全部是编写本仓库时虚构的，不含任何真实事项、题目、条目或对话。
- **无凭据**：明文 token、密码哈希、云环境 ID、存储桶名、账号 ID 均以占位符代替，需要从环境变量或运行时注入。
- **无调试残留**：浏览器自动化产生的快照/日志、生产备份、`.bak` 文件均未收录。
- **私密内容仍在你手里**：媒体库的私密条目、照片等采用客户端加密，密钥只存在于浏览器内存中，服务端只见密文。

如果你要公开自己的衍生版本，建议同样跑一遍扫描：

```bash
# 查云环境域名 / 账号 ID / 明文长串凭据（把输出逐条看一眼）
grep -rE 'app\.tcloudbase\.com|eyJ[A-Za-z0-9_-]{20,}|AKID[A-Za-z0-9]{12,}|"token"\s*:\s*"[^"]{16,}"' .
# 查调试快照
find . -name '.playwright-cli' -o -name '*.bak' -o -name '*.db'
```

云开发的环境 ID 形如 `<自定义前缀>-<16 位十六进制>`，账号 ID 是 10 位数字——
这两样都别写进 README 或注释里，哪怕是「举例」。写扫描命令时用通用模式，不要拿自己环境里的真实值当样例。

## 许可

MIT —— 随便拿去改、拿去部署、拿去学习。如果这套结构帮到了你，欢迎 star；若能顺手指出哪里设计得不好，更好。

方法论原文：[从记账到 AI 审计：关于记录自己的这个事](https://misaka10013.cn/p/417914099.html)
