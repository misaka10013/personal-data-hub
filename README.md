# Personal Data Hub · 个人数据中枢

把散落各处的个人记录汇进同一个腾讯云开发环境：**十个自建应用 + 三个外部应用 → 一个云函数（路由表）→ 两条出口**（只读 `/api/ai`、给 AI 接入的 `/api/mcp`）。外部三个是别人做的——一木记账、一木记物（各自官方 MCP）、白守日记，不在本仓库部署。

**先看效果**：[产品页 · 架构 / 组成 / 界面截图](https://misaka10013.cn/portfolio/projects/personal-data-hub.html) ｜ [作者博客](https://misaka10013.cn/) ｜ [方法论长文](https://misaka10013.cn/p/417914099.html)

本仓库是脱敏后的完整源码，**不含真实数据、云环境地址和凭据**；交给 AI 读 [`AGENTS.md`](./AGENTS.md) 就能装一套你自己的。

## 装完是什么样

| 应用 | 在线看 | 访问 | 一句话 |
|---|---|---|---|
| 事项台 | [界面截图](https://misaka10013.cn/portfolio/projects/personal-data-hub.html#ui) | 需主密码 | 四个清单、四象限、重复任务、子任务 |
| 学习台 | [界面截图](https://misaka10013.cn/portfolio/projects/personal-data-hub.html#ui) | 需主密码 | FSRS 间隔重复刷题，今日待学 / 预计耗时 / 平均掌握 |
| 思想集 | [界面截图](https://misaka10013.cn/portfolio/projects/personal-data-hub.html#ui) | 需主密码 | 想法卡片摊在画布上，条目之间用有向连线 |
| 媒体库 | [misaka10013.cn/media/](https://misaka10013.cn/media/) | 公开读 | 书 / 影 / 番 / 游条目，私密条目端上加密 |
| 追星档案 | [misaka10013.cn/people/](https://misaka10013.cn/people/) | 公开读 | 人物档案与筛选 |
| 足迹地图 | [misaka10013.cn/map/](https://misaka10013.cn/map/) | 公开读 | 去过的、想去的点，带 Markdown 路书 |
| 照片墙 | — | 需登录 | 图库：缩略图 + 签名 URL |
| 聊天 / 语音 / 阅读 | — | 只服务端 | 见下方「服务端模块」 |

上面三个要主密码才能进，所以只放截图：

<p>
  <img src="https://misaka10013.cn/portfolio/assets/img/hub/todo.png" width="820" alt="事项台界面">
  <br><em>事项台</em><br><br>
  <img src="https://misaka10013.cn/portfolio/assets/img/hub/learn.png" width="820" alt="学习台界面">
  <br><em>学习台</em><br><br>
  <img src="https://misaka10013.cn/portfolio/assets/img/hub/thoughts.png" width="820" alt="思想集界面">
  <br><em>思想集</em>
</p>

## 交给 AI 一键安装

把仓库（或压缩包）交给能执行命令的 AI，让它读 [`AGENTS.md`](./AGENTS.md)。它会一次问清：**CloudBase 环境 ID、域名、要装哪些应用、主密码**，然后跑 `install/` 下的脚本完成配置 → 部署 → 自检，并把导航页 `apps/index.html` 和各应用入口交给你。

想自己跑：见 [`install/README.md`](./install/README.md)（`configure.mjs` → `deploy.mjs` → `verify.mjs` 三条命令 + 参数）。

## 仓库结构

| 目录 | 内容 |
|---|---|
| `apps/` | 7 个前端应用（`todo` `learn` `media` `people` `map` `photos` `thoughts`）+ 导航页 `index.html` + 公共库 `_lib/`（登录鉴权、WebCrypto 加解密、vendor） |
| `cloudfunctions/api/` | 唯一云函数：`index.js` 用路由表分发 `/todo/*`、`/learn/*`、`/media/*`、`/thoughts/*`、`/ai/*` 等；各业务模块按需 `require` |
| `install/` | 安装脚本、`manifest.json`（应用清单）、安装说明 |
| `examples/` | 虚构样例数据 |

## 服务端模块（无独立页面）

| 模块 | 路由 | 要点 |
|---|---|---|
| 聊天记录 | `/ai/chat` | 只读检索（目录 → 正文 + 正则）；**不含采集端**，需自备（如微信合并转发机器人） |
| 语音记录 | `/vl/*`、`/ai/voicelog` | 按会话同步、软删、AI 校对；数据端是 [voice-logger](https://github.com/misaka10013/voice-logger)。两套 token 存 `vl_writetoken`（写/删/校对）与 `vl_readtoken`（读）集合；`/vl/proofread` 会花模型额度 |
| 阅读记录 | `/ai/reading`、`/rsync/*` | 阅读时长 / 设备 / 高亮只读；由分片同步接口写入；配套 App [margina](https://github.com/misaka10013/margina) |
| MCP | `/mcp` | 给 AI 客户端的工具：读目录、读数据、写事项台（Streamable HTTP，无状态） |
| 站点工具 | `/relay/*`、`/atlas/*`、`/media/ai*`、`/res/ai*` | 中转、历史地图、AI 补全等，不装不影响核心应用 |

## 数据与隐私

- **无真实数据**：`examples/` 与 `apps/*/data/` 均为虚构或空样例。
- **无凭据**：云环境 ID、token、密码哈希都是占位符，由 `install/` 在本地生成进 `.env`、`cloudbaserc.json`（已 gitignore）。
- **私密内容仍在你手里**：媒体库私密条目、私密点位在客户端加密，密钥只存在浏览器内存，服务端只见密文。
- 公开衍生版前建议自查一遍：

```bash
grep -rE 'app\.tcloudbase\.com|eyJ[A-Za-z0-9_-]{20,}|AKID[A-Za-z0-9]{12,}|"token"\s*:\s*"[^"]{16,}"' .
find . -name '.playwright-cli' -o -name '*.bak' -o -name '.db'
```

## 许可

MIT —— 随便拿去改、部署、学习。若这套结构帮到了你，欢迎 star。
