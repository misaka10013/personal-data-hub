# AGENTS.md — 给 AI 的安装手册

你在一个「个人数据中枢」仓库里。用户想照这个仓库复刻一套自己的：几个 Web 应用 + 一个云函数 + 一个给 AI 读写的数据出口。

**做法：先问 → 配置 → 部署 → 自检 → 交付。每一阶段做完向用户汇报一行结果，再进下一阶段。**

---

## 铁律

1. **先问后做。** `envId`、域名、主密码、要不要装哪些应用——全部来自用户回答，不要自己编、不要假装已有。
2. **一轮问完。** 下面「必须问用户的」五个问题一次问清；不要在四个不同回合里逐个挤牙膏。
3. **密钥只落本地。** `.env`、`cloudbaserc.json`、`apps/_enabled.json` 都在 `.gitignore` 里。不要把真实值写进任何被 git 跟踪的文件。
4. **失败先看错误。** 脚本失败先读 stderr 再改，不要重复盲跑同一条命令超过 2 次；仍不行就把错误原文交给用户。
5. **不改实现代码。** 本手册的脚本会改 `apps/_lib/auth.js` 等处的占位 API 地址，这是预期内的；除此之外不要改 `cloudfunctions/api/*.js`、`apps/*` 的源码。

---

## 必须问用户的（一次问完，照抄这张表）

| # | 问题 | 说明 |
|---|---|---|
| 1 | **有没有腾讯云开发（CloudBase）环境？** | 有 → 要 **环境 ID**（形如 `xxx-1a2b3c4d`）与地域（默认 `ap-shanghai`）。没有 → 让用户去 https://cloud.tencent.com/product/tcb 注册、实名、建一个**按量计费**环境，回来给 envId |
| 2 | **有自定义域名吗？** | 没有 → 直接用环境默认域名 `https://<envId>.<region>.app.tcloudbase.com`，不需要备案和解析。有 → 可选：以后在控制台「HTTP 访问服务 / 静态托管」绑定；**中国大陆节点的自定义域名需备案**，没备案就别走这条 |
| 3 | **要装哪些应用？** | 把 `install/manifest.json` 里 `apps` 的条目列成表（id / 名称 / 一句话 / 默认是否装）让用户勾选；回复「默认」= 只装 `default: true` 的。`--apps all` = 全装 |
| 4 | **主密码设什么？** | 至少 8 位，登录全部应用共用。用户不想自己想 → 用 `node install/set-password.mjs --generate` 生成一个给用户确认 |
| 5 | （可选）**有 AI 客户端要接吗？** | 有 → 装 `mcp`，部署后把只读 token 与 `/api/ai`、`/api/mcp` 地址交给用户 |

> 外部应用（一木记账、一木记物、白守、页边、voice-logger）**不需要部署**，它们是别人做的，见 manifest 的 `external`，最后提醒用户一句即可。

---

## 安装流程

### 第 0 步 · 环境检查

```bash
node -v                                    # 需要 >= 18（脚本用 fetch / ESM）
cloudbase -v                               # 没有就 npm i -g @cloudbase/cli
cloudbase login                            # 打开浏览器登录腾讯云（用户亲自操作）
cloudbase env list                         # 确认能看到用户的 envId
```

### 第 1 步 · 配置（本地，不花钱）

```bash
node install/configure.mjs \
  --env-id <envId> --region <region> \
  --apps <勾选的 id 逗号分隔 或 all> \
  --password '<主密码>'
```

脚本会：
- 把 `apps/` 下 `YOUR-ENV-ID` 占位地址替换成用户的 API 地址
- 生成 `.env`（随机 `TOKEN_SECRET` + 主密码哈希 `MAIN_PASS_HASH`）
- 生成 `cloudbaserc.json`（部署用）
- 写 `apps/_enabled.json` 与 `apps/_manifest.json`（导航页据此显示）

### 第 2 步 · 部署 + 初始化数据

```bash
node install/deploy.mjs
```

会依次：`cloudbase fn deploy api` → 建数据库集合 → 写 token 文档与 `auth_guard/main`。
- 先想干看会跑哪些命令：加 `--dry-run`
- 只想部署函数、不动数据库：加 `--skip-data`

如果云函数部署好了但 `https://.../api/health` 返回 404：到控制台「HTTP 访问服务」补一条路由 `/api` → 云函数 `api`（或 `cloudbase routes add`）。

### 第 3 步 · 自检

```bash
node install/verify.mjs \
  --api-base https://<envId>.<region>.app.tcloudbase.com/api \
  --password '<主密码>' \
  --ai-token '<.env 里的 AI_READ_TOKEN>'
```

五项全过才算装好：

| 检查 | 不过怎么办 |
|---|---|
| `GET /health` 200 | apiBase 写错 / `/api` 路由没配 / 函数没部署上 |
| `configured.tokenSecret` | `.env` 没 `TOKEN_SECRET`；重跑 configure 再 deploy |
| `configured.password` | 跑 `node install/set-password.mjs --password '...' --write-env` 后重新 deploy；或在控制台给 `auth_guard/main` 写 `passHash` |
| `POST /auth/login` + `/auth/ping` | 密码不对（被锁定 10 分钟）或 `TOKEN_SECRET` 变了 |
| `GET /ai` | `tl_readtoken/ai` 的 `token` 与传给 `--ai-token` 的不一致 |

### 第 4 步 · 打开导航页

```bash
python3 -m http.server 8080        # 或任何静态服务器；必须在仓库根目录
# 浏览器打开 http://localhost:8080/apps/
```

- 导航页只显示勾选的应用；点卡片进对应应用。
- 需要登录的应用用第 4 问的主密码。
- 要放到线上：把 `apps/` 与 `install/` 一起托管（如 CloudBase 静态托管），保持相对位置；`apps/_manifest.json` 已生成，导航页可优先读它。

### 第 5 步 · 交给用户的一页清单

写清楚：导航页地址、各应用地址、主密码（提醒自存）、AI 只读 token、`/api/ai` 与 `/api/mcp` 地址、已装/未装清单、下一步（绑域名、接外部 App）。

---

## 脚本速查

| 脚本 | 作用 | 依赖 |
|---|---|---|
| `install/manifest.json` | 应用与模块清单（id、前端目录、路由、集合、鉴权、是否默认） | — |
| `install/configure.mjs` | 改 API 地址、写 `.env` / `cloudbaserc.json` / `apps/_enabled.json` | node |
| `install/set-password.mjs` | 生成主密码哈希（PBKDF2 120000 / SHA-256） | node |
| `install/deploy.mjs` | 部署云函数、建集合、写 token 与主密码文档 | cloudbase CLI + 已登录 |
| `install/verify.mjs` | 部署后 HTTP 自检 | node ≥ 18 |

---

## 常见报错

| 现象 | 原因 | 处理 |
|---|---|---|
| `找不到 cloudbaserc.json` | 没先配置 | 跑 `configure.mjs --env-id ...` |
| `cloudbase login` 一直转圈 | 用户没登录/网络 | 让用户在自己终端里跑一次 `cloudbase login` |
| 部署成功但访问 404 | HTTP 访问服务未绑定 `/api` 路径 | 控制台「HTTP 访问服务」加路由，或 `cloudbase routes add` |
| `deploy.mjs` 建集合那步报错 | 该环境禁用或字段不同 | 在控制台数据库手动建集合；集合名在 manifest 每个应用的 `collections` 里 |
| 登录 401 且 `remainTries` 在减少 | 密码错 | 确认主密码；错了等 10 分钟或换 IP |
| 页面空白 / 读不到 manifest | 直接 `file://` 打开了 | 用静态服务器打开（`python3 -m http.server`） |

---

## 这个仓库的结构（记一眼就够）

```
apps/            7 个前端应用 + _lib（鉴权/加密公共件）+ index.html 导航页
cloudfunctions/api/   一个云函数：index.js 路由表 + 各业务模块（按需 require）
install/         manifest.json + 四个安装脚本（本手册对应的实现）
examples/        虚构样例数据（结构参考，不含真实数据）
.env.example     环境变量模板（.env 由 configure 生成，已 gitignore）
```
