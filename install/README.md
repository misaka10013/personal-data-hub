# 安装 / 复刻

把本仓库变成你自己那套「个人数据中枢」只有四步，全部脚本都在这个目录里。

## 方式一：把仓库交给 AI（推荐）

仓库根目录有 [`AGENTS.md`](../AGENTS.md)。把仓库交给一个能执行命令的 AI（Claude Code / Codex / WorkBuddy 等），它会：

1. 先问你：有没有 CloudBase 环境、有没有域名、要装哪些应用、主密码设什么
2. 跑 `configure` → `deploy` → `verify`
3. 把导航页地址与各应用入口交给你

你只需要回答问题和在 `cloudbase login` 时打开浏览器登录。

## 方式二：自己跑

前置：Node ≥ 18；`npm i -g @cloudbase/cli` 并 `cloudbase login`；一个[腾讯云开发 CloudBase](https://cloud.tencent.com/product/tcb) 按量计费环境。

```bash
# 1. 配置：写 API 地址、.env、cloudbaserc.json、apps/_enabled.json
node install/configure.mjs \
  --env-id <你的环境ID> --region ap-shanghai \
  --apps todo,learn,media,people,map,photos,thoughts,chat,vl,reading,mcp \
  --password '<主密码>'

# 2. 部署云函数 + 初始化集合 / token
node install/deploy.mjs

# 3. 自检
node install/verify.mjs \
  --api-base https://<环境ID>.<region>.app.tcloudbase.com/api \
  --password '<主密码>' \
  --ai-token '<.env 里的 AI_READ_TOKEN>'

# 4. 打开导航页
python3 -m http.server 8080     # 在仓库根目录
# http://localhost:8080/apps/
```

## 文件说明

| 文件 | 作用 |
|---|---|
| `manifest.json` | 应用 / 模块清单：id、前端目录、云函数模块、路由、数据库集合、鉴权方式、是否默认安装 |
| `configure.mjs` | 替换 `apps/` 下的 API 占位地址；生成 `.env`、`cloudbaserc.json`、`apps/_enabled.json`、`apps/_manifest.json` |
| `set-password.mjs` | 单独生成主密码的 PBKDF2 哈希（与云函数 `derivePassHash` 同参数） |
| `deploy.mjs` | 调 CloudBase CLI 部署 `api` 云函数（HTTP 路径 `/api`）；建集合；写 token 与主密码文档 |
| `verify.mjs` | HTTP 自检：`/health`、配置项、登录、`/ai` 数据目录 |

`--apps` 的取值是 `manifest.json` 里每个应用的 `id`；`all` 表示全部。不传 = 默认（`default: true` 的条目）。

## 生成物（都在 .gitignore 里）

- `.env` —— `TOKEN_SECRET`、`MAIN_PASS_HASH`、`AI_READ_TOKEN`、`TODO_WRITE_TOKEN`、`TH_WRITE_TOKEN`
- `cloudbaserc.json` —— 云函数部署配置（含 envId 与 envVariables）
- `apps/_enabled.json` / `apps/_manifest.json` —— 导航页数据

## 常见问题

| 现象 | 处理 |
|---|---|
| `找不到 cloudbaserc.json` | 没跑 configure，或 configure 没带 `--env-id` |
| 部署成功但 `/api/health` 404 | 云开发控制台「HTTP 访问服务」加一条 `/api` → 云函数 `api` |
| 集合没建上 | 控制台「数据库」手动创建 manifest 里列出的集合名（空集合即可） |
| 登录提示未配置主密码 | 跑 `node install/set-password.mjs --password '...' --write-env` 后重新 `deploy.mjs` |
| 导航页读不到清单 | 用静态服务器打开，别用 `file://` |
