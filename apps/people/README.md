# 追星档案（/people/）

独立静态页，**云端驱动**：数据主副本在腾讯云开发（CloudBase）的 `people` 数据集。

> 这个文件夹在 `_config.yml` 的 `skip_render: people/**` 里 —— Hexo 不渲染，原样复制到产物。
> 导航入口在 `_config.anzhiyu.yml` 的 `menu.我的.追星档案`。

## ⚠️ 没有降级快照，这是刻意的

这里曾经有一份 `data/{people-data,people-photos,people-photos-size}.js` 作为「云端不可达时的降级快照」。
**2026-10-01 已整体删除，且不再生成**，因为它是公开可下载的，而内容是：

1. **全部 74 人的名单**（含已转私密的 `p2`）—— 等于把「私密人物是谁」直接告诉访客，
   与「隐藏此人 = 不让陌生访客知道我在关注她」这个功能宗旨直接冲突
2. **直连 COS 的真实照片 URL**（实测可 200 下载）—— 泄漏的不只是名字
3. 云端不可达时，前端会退到这份快照，把 74 人**全部当公开人物渲染**，私密人物直接以公开卡片出现，
   连「另有 N 位私密」的提示都没有
4. 快照的 `note` 全是占位文字（「这里是关于这位的私人记录占位文字。」）——
   真降级时访客看到的是一页假资料，比明确报错更糟
5. **没有时效性保障**：你是在页面上点「隐藏此人 / 恢复显示」的，快照不会跟着更新，
   迟早静默不一致（和 `set-main-pass.js` 漏数据集是同一种病：不报错、只是悄悄过期）

现在云端接口拿不到数据时，页面会明确显示「云端数据暂时不可达 —— 请稍后刷新重试」。
⚠️ 因为 `window.__PEOPLE__` 恒为 `undefined`，`app.js` 的降级分支**必须带空值兜底**
（`(((window.__PEOPLE__||{}).items)||[])`），否则是 TypeError、整个脚本挂掉。
`_tools/_split-people.cjs` 也已改成**不再生成** `data/`，并会主动清掉历史遗留目录。

## 文件

| 文件 | 作用 |
|---|---|
| `index.html` | 结构（约 7 KB，只有骨架，**手工维护**） |
| `style.css` | 样式：主题变量 / 首屏 / 列表 / 详情 / 弹窗 / 通用件（约 45 KB） |
| `app.js` | 全部业务逻辑（一个 IIFE，约 123 KB） |
| `README.md` | 本文件（⚠️ 线上可公开下载，别写敏感信息） |

### ⚠️ `style.css` / `app.js` / `index.html` 的 body 都是自动同步的

源文件是 `_tools/_people-preview/b-photobook.html`（一个 3200+ 行的单文件）。

```bash
# 改完预览页后，把改动同步到正式页
node _tools/_split-people.cjs
```

它会重写：`style.css`、`app.js`、以及 `index.html` 的 **body 骨架**（`data/` 已停用，见文首）
（只替换 `<body>` 到第一个 `<script src=` 之间的内容）。

**`index.html` 的 head（meta/title）和脚本引用（`../photos/…` 这类相对路径）是手工维护的**，
因为正式页与预览页的路径层级不同，脚本不会碰它们。

> 踩过：早先 body 也要手工同步，结果加了新按钮忘了同步过去，产物里就没有那个按钮 —— 所以改成自动。
>
> 🔴 又踩过一次：`bodyInner` 会带上**预览页自己的** `<script src=...>`，而替换锚点
> `html.slice(bEnd)`（`bEnd` = 全文第一个 `<script src=`）会保留旧块 → **每跑一次就多前置一份**，
> 实测攒到 5 份、30 个 404 请求（也是「整页加载卡顿」的一部分）。已修：截到第一个 `<script src=` 之前。

## 数据模型

云端数据集：`media` 集合里 `_id='people'` 的文档 → `{ items: [...], priv: [...], rev, privPhotoCount }`。

人物条目（公开部分）：

```jsonc
{
  "id": "p2",              // ⚠️ 主键，写真路径里嵌着它（people/pub/p2/001.bin）—— 绝不可改
  "name": "某位人物",        // ⚠️ 别拿真实（尤其是私密）人物的名字当示例 —— 本文件线上可下载
  "tier": "S",             // S | A | B | watch（4 个枚举，见 app.js 的 TIERN）
  "region": "中国",        // 中国 | 日本 | 美国
  "birth": "1971-02-11",
  "height": 159,
  "blood": "B",
  "tags": ["歌手","颜值"],  // 目前全站共 9 个标签，很收敛
  "note": "公开记录（Markdown）",
  "tagline": "一句话简介",   // 可选。⚠️ 没有时前端会按 id 哈希**生成占位文案**（打 _taglineAuto 标记）
  "noteCipher": "{...}",   // 私密记录（密文块 **JSON 字符串**，后端靠 typeof===string 判断脱敏）
  "photos": [ { "path":"people/pub/p2/001.bin", "w":768, "h":576, "label":"", "priv":true } ]
}
```

### 二次元角色（`kind: "acg"`，2026-12-31 加）

本页现在是**两面**：三次元人物（缺省）与二次元角色。同一条目用 `kind` 区分，老数据零迁移（没有 `kind` 就是三次元）。

```jsonc
{
  "id": "a2",              // 二次元条目统一 a<序号>，与三次元 p<序号> 不重叠
  "kind": "acg",           // 缺省 = 三次元人物
  "name": "爱蜜莉雅",
  "tier": "S",             // 由 score 推导：5→S 4→A 3→B 1~2/无→watch（§前端 tierOfScore）
  "score": 5,              // 主观评分 1~5；在编辑面板改评分会联动 tier
  "series": "Re:从零开始的异世界生活",  // 作品
  "stype": "轻小说",        // 动画 | 游戏 | 轻小说 | 漫画（Fate系列 / Another 归动画）
  "cv": "高桥李依", "alias": "别名", "foreign": "外文名", "keyword": "温柔",
  "photos": []             // 立绘沿用同一套 photos / 混淆上传 / 私密机制，无需新后端
}
```

- **切面**：devbar 的「三次元 / 二次元」开关，状态落在 `html[data-side]` + `localStorage.peopleSide`；
  **不写进 URL**（hash 留给详情深链）。切换时重置筛选、重建首屏轮播与随机滚动窗（`buildHero/buildRoll`）、重渲染列表。
- **皮肤**：樱紫泡泡。只叠一套 CSS 变量 + 少数定向覆盖，全部挂在 `html[data-side="acg"]` 下（三次元面样式不变）。
  文案在 `updateChrome()` 里切：追星档案↔角色档案、写真↔立绘、地区↔类型；层级 S/A/B/观察中 两面沿用。
- **筛选 / 搜索**：二次元面筛选项是 `STYPES`（按 `stype`），搜索覆盖 name / alias / series / cv / tags / tagline；不使用 `region`。
- **空态**：某一面 0 条时首屏出 `.hempty`、列表 hint 给对应文案，轮播/滚动窗不建（避免 N=0 的 NaN）。
- **深链**：`#a2` 在三次元状态下打开也会先自动切到二次元面再开详情；`#p2` 同理反向。
- **数据导入**：`_tools/_people-preview/_build-acg-import.cjs` 从 `dmrw.source.csv`（GBK 原表）清洗出
  `acg-import.json` + `acg-import-report.md`（评分→层级、作品名归一、别名拆分；age/birth/school 等手动字段不展示）。
  `age/birth` 等仍随条目入库但详情页不展示（手动收集、准确性不够）。
- **写入云端**：`node _tools/seed-acg-people.js --dry-run|--apply`（`--apply` 前先 `node _tools/_mktoken.cjs`；
  按 40 条/60 KB 分批 `pub` 追加，撞 409 自动重读 rev 重发，写后逐个核字段）。导入前完整备份在
  `_tools/_backup-people-before-acg-20261231.json`（rev 232，73 条 + priv 1）。
- 后端**零改动**：`/people/list` 原样透传全部字段，`/people/ops` 的 `pub` 是整条覆盖。

### 三维私密

| 维度 | 存法 | 未解锁时 |
|---|---|---|
| ① 私密**人物** | 整条进 `doc.priv` 密文块 | 完全不下发（`priv` 数组为空） |
| ② 私密**记录** | 公开条目内的 `noteCipher` | 剥掉 `noteCipher`，只留 `hasPrivNote:true` |
| ③ 私密**写真** | 路径前缀 `people/priv/` | **连 path 都不下发**，只给计数 `privPhotoCount` |

三者**可自由组合**（公开人物也能单独带私密记录 / 私密写真）。

### 写真存储与签名

图片在云存储私有桶（与 `res` 同桶），前缀 `people/`：
- 公开写真 `people/pub/<id>/<序号>.bin` —— 加头混淆，`/people/list` 时顺带签 **24h** 裸 URL
- 公开缩略图 `people/pub/<id>/<序号>.t.bin` —— 同上，**400px**
- 私密写真 `people/priv/<id>/<随机>.bin` —— AES 真加密，**必须解锁后另调 `/people/sign`** 换 **10 分钟**链接

> 🔴 私密写真漏调 `/people/sign` 的症状是「私密图全破图」；
> 公开写真下发时**必须同时给 `path` 和 `thumbPath`** —— 只给签名 URL 的话前端回传时会把路径抹掉，
> 照片会「消失」/「缩略图白传」（踩过一次真事故）。

## 缩略图分级（重要，别乱改）

图片是混淆/加密字节，**不能在服务端缩**（会破坏头），所以各档必须在上传时由浏览器生成。

| 用途 | 用哪档 | 平均体积 |
|---|---|---|
| 列表卡片 / 随机窗头像 / 轮播缩略轨 / 详情写真网格 | **400px 缩略图**（`thumbUrl`） | ~30KB |
| 首页轮播主图 / 详情页 hero | 原图（`url`） | ~184KB |
| **灯箱（点开放大）** | **原图**（点开前会先把原图换上去） | ~184KB |

- 前端统一走 `picUrl(ph, wantThumb)` 取地址；老图没有 `thumbUrl` 会自动回退原图
- **实测过：原图本身大多只有 400~600px 宽**，所以「1000px 高清档」是白做的（`makeThumb` 遇到小图原样返回）。
  真正有效的只有一档 400px（原图的 16%）
- 上传时 `processUpload` 会同时产出 `main` + `thumb`；原图 ≤400px 时不重复上传
- 灯箱要高清：`openByCard()` 里**先把原图还原出来再 `viewer.view()`**（`loadBlobUrl` 有缓存，第二次点秒开）

### 回填历史缩略图

早期上传的图没有缩略图，用这个脚本补（幂等，可反复跑）：

```bash
NODE_PATH="C:/Users/LEGION/AppData/Roaming/npm/node_modules" \
  node _tools/_people-preview/backfill-thumbs.js            # 全量
  node _tools/_people-preview/backfill-thumbs.js --dry      # 只看规模
  node _tools/_people-preview/backfill-thumbs.js --limit=5  # 试跑几张
```

⚠️ 必须在**浏览器里**跑（要 canvas 与页面上的 `MisakaPhotoProtect`，Node 侧没有 canvas）。
⚠️ 图片是混淆字节，缩略前**必须先 `load()` 还原**，直接丢给 canvas 会 `img-load-failed`。

## 后端接口

| 路由 | 说明 |
|---|---|
| `GET /people/list` | 公开人物（脱敏 + 公开写真签名）+ 私密人物密文块 + 热度计数 |
| `POST /people/ops` | 增量写入（`pub` / `priv` / `privdel`，带 `rev` 乐观锁） |
| `POST /people/sign` | 私密写真按需签 10 分钟链接（**单次最多 50 个路径**，返回 `{urls:[{path,url}]}` 数组） |
| `POST /people/uploadurl` | 签上传凭证（浏览器 XHR PUT 直传，单张 ≤20 MB） |
| `POST /people/hit` | **热度计数（访问 / 点赞）—— 全站唯一免 token 的写路径** |
| `POST /people/photodel` | **真正删除云存储里的照片（要 token）—— 全后端唯一一条破坏性路由** |

后端源码：`cloudfunctions/api/index.js` 里 `routePeopleList` / `routePeopleSign` / `routePeopleUploadUrl` / `routePeopleHit` 那几节。

### `POST /people/hit`

```json
{ "id": "p3", "kind": "view" | "like", "photo": "people/pub/p3/001.bin" }
```

- 计数落在 people 文档顶层 `views.<id>` / `likes.<id>`，用原子 `_.inc(1)`，
  **绝不推进 `rev`、不动 `items`**（否则管理端每次提交都会撞 409）
- ⚠️ 这是公开接口，安全边界得自己兜：`kind` 白名单 + `id` 必须真实存在（`items` 或 `priv` 里都算）+
  **60 秒窗口去重**（`hitAt`，key = `IP|kind|id|photo` 且 `.` 已转义成 `_`）+ **每 IP 每分钟 60 次**（`hitIp`）
- 🔴 这两张状态表**必须持久化在文档里，不能放云函数模块级变量** ——
  实测模块级 Map 在 6 对完全相同请求里漏了 3 对（多实例 + 实例回收，跨实例看不见进程内存）
- 🔴 写回时要用 `_.set(value)`，**不能用 `update({hitAt: {...}})`** ——
  后者是「按点号合并、只增不删」，剪枝会静默失效（实测 10 条变 11 条、无限膨胀）
- 🔴 匿名请求下 `/people/list` **只下发「本次真发出去的那些人」的计数 key** ——
  否则光看 key 就能推断出「藏着某个人还被点了 37 次」，破坏「未解锁不下发 priv」铁律

### `POST /people/photodel`（破坏性，2026-10-01 新增）

```json
{ "personId": "p9", "paths": ["people/pub/p9/027-k3f9.bin"] }
```

**五道护栏**（这是全后端第一条不可逆路由，按最严来）：

| # | 护栏 | 防什么 |
|---|---|---|
| ① | 必须带 token（`authOf`） | 访客/未解锁的人删不了 |
| ② | 路径必须在 `people/` 下（`peoplePathOk`） | 越权删别的数据集的对象（如 `res/` 的下载文件） |
| ③ | 路径形态必须是 `people/(pub\|priv)/<personId>/<文件名>`，且 `personId` 真实存在、**且与请求里的 personId 一致** | 乱造路径 / 删别人的照片 |
| ④ | **该 path 仍被 `items` 里任何条目引用 → 跳过不删**（返回 `skipped`） | 重复引用的产物（两条记录指向同一文件），删了会**连环破图** |
| ⑤ | 缩略图 `xxx.bin` → `xxx.t.bin` 由后端推导，一起删 | 每删一张都留个孤儿缩略图 |

另外路径穿越（`../`）、非 `.bin` 形态都会被拒。
`deleteFile` 对「本来就不存在」的文件也算成功（幂等），重复删不会报错。

⚠️ **调用顺序由前端保证：先摘清单（`/people/ops` 成功）再调本接口。** 反过来会破图。
⚠️ 别用 `tcb storage rm "people/pub/<id>/*"` 这类**通配删除** —— 会把该人物**还在用**的照片一起删掉。
要清也用 `_tools/find-orphan-photos.cjs`（只读对账）+ 逐 key 精确删 + `--dry-run` 预演。

## 排位系统

**层级是硬边界**（S 永远在 A 前面，热度再高也不越层），层内按热度降序，同分时按**当前数组顺序** tie-break
（→ 零热度时列表与上线前完全一致，也正好保住了「隐藏人物插回原位」那套 `mergeByOrder`）。

```
hot(p) = max(0, 1.0 × log₂(1 + 访问数) + 4.0 × log₂(1 + 点赞数) − 3)
排序    = 层级升序 → hot 降序 → 数组下标升序
```

三个参数的用意：

| 部件 | 为什么这么设计 |
|---|---|
| `log₂` 而非线性 | 边际递减，越往后越难提升。**这本身就是最好的防刷**（刷 1000 次只有 10 分，正常积累 30 次就有 5 分） |
| `− 3` 软门槛 | 前 3 分热度被吸收 → 实现「点一两次看不出变化」。写成 `max(0, x−3)` 在门槛处**连续**，不会跳变 |
| 权重 `4 : 1` | 点赞的对数权重是访问的 4 倍 |

**换算表**（改参数后请同步更新）：

| 想达到的效果 | 需要访问数 | 需要点赞数 |
|---|---|---|
| 开始浮出水面（hot > 0） | 8 次 | 1 次 |
| 前进约 1 个名次 | ≈16 次 | 1 次 |
| 前进约 3 个名次 | ≈64 次 | 2 次 |
| 拉开 5 分 | 255 次 | 3 次 |

> 0 附近 **1 次点赞 ≈ 15 次访问**（由 `1+v = (1+l)⁴` 得出）。
> ⚠️ 这只是**稳态**表现 —— 数据还少的时候点一次就会登顶，那是数据分布问题，不是公式问题。

参数常量在 `app.js` 的 `HOT_SOFT` / `W_VIEW` / `W_LIKE`。

### 实现位置与三个必须知道的点

| 位置 | 说明 |
|---|---|
| `rankSort()` 在 `render()` 里调用 | ⚠️ **列表原本完全没排序**（`list` 只 `filter` 就渲染）。改 `fame()`（那是首屏轮播池用的）对列表**毫无影响** |
| `openDetail(p, pushHash, hitView)` | ⚠️ `hitView` **必须由调用点显式传 `true`**。默认 `false` —— 因为 `openDetail` 会被 popstate / `refreshDetailIfOpen` / 解锁后重渲染反复调用，无条件打点会重复计数 |
| 灯箱点赞按钮 | 塞进 `.viewer-toolbar > ul` 的一个 `<li>`（viewer.js 没有自定义 toolbar 项的接口），挂 `viewed` 事件**幂等重挂**（viewer 每次 open 都重建工具栏 DOM）。必须显式覆盖 `.viewer-toolbar>ul>li` 的 24×24 圆形容器样式 |

点赞后**不立刻重排列表**（那会白建 74 张卡、重新触发一轮图片请求），只就地改数字；
置 `vNeedRerank` 标记，**关闭详情回列表时**才 `render()` 一次。

### 清零热度

```bash
node _tools/reset-people-heat.cjs            # dry-run，只读出来看看
node _tools/reset-people-heat.cjs --apply    # 真写
```

只重置 `views` / `likes` / `hitAt` / `hitIp` 四个字段，**`rev` 与 `items` 不动**。
（测试把计数刷高之后用它恢复干净基线）

## 常见操作

### 加 / 改人物

**在页面上解锁后直接编辑**（推荐）——「编辑 · 公开资料」面板里能改全部字段 + 上传照片。
批量导入见 `_tools/seed-people.js`。

### 改主密码

```bash
node _tools/set-main-pass.js --dry-run   # 先看清单（不写任何东西）
node _tools/set-main-pass.js             # 正式改：全数据集 rekey + 可选同步 Twikoo
```
⚠️ 这个脚本**必须遍历所有数据集** —— 漏一个不报错、只静默跳过（踩过：地图 324 条私密数据被改废）。

本页涉及两类要换钥匙的东西，脚本都必须覆盖：
- `priv` 密文块（私密人物）
- 公开条目里的 `noteCipher`（私密记录）—— 写回时走整条 `pub` 覆盖，必须剥掉 `hasPrivNote` / `privPhotoCount` / 签名 `url`，并保留 `photos[].path` / `thumbPath`

> ⚠️ 2026-12-02 之前的版本漏了 people 整体（`DATA_SETS` 里没这一行），线上 1 个私密人物 + 2 条私密记录在改密码时会永久锁死。

> ⚠️ **people 的密文块 `kdf.salt` 是空串**：`sealToStr()` / `MisakaSecrets.seal(key, x)` 都不传 `kdfMeta`，
> 而 `seal()` 的默认写法是 `salt: (kdfMeta && kdfMeta.salt) || ''`。这些密文实际是用**全站固定 salt**
> （`bWlzYWthLW1haW4tdjE=`，即 `misaka-main-v1`）+ 600000 轮派生的钥匙加密的。
> 任何改密码/迁移脚本只要直接读 `blob.kdf.salt` 就会拿到空串、派生出另一把钥匙，
> 表现是这 3 条**全部**"旧密码和新密码都解不开"—— 别删，改用固定 salt 就能解开（2026-12-02 踩过）。

### 改样式

直接改 `style.css`，或改预览页后 `node _tools/_split-people.cjs` 同步。
深浅色是**两套 CSS 变量**（`:root` + `html[data-theme="dark"]`），新增颜色请用变量，别写死。

### ⚠️ 改完必须 bump 版本号

页面没有 Cache-Control，靠 query 参数失效缓存。改 `style.css` 或 `app.js` 后，
**改 `index.html` 里对应的 `?v=YYYYMMDDx`**（同日多次改 `a`→`b`→`c`）。
`data/*.js` 不用版本参数（内容按名字固定）。

## 深链

详情页 URL 形如 `#p2`（人物 id），可分享、支持浏览器前进后退。
实现要点与踩过的坑（`history.state` 当标记、`onclick` 传 event 对象、同文档 hash 变化）见
skill `hexo-anzhiyu-custom-page` 的「给自定义页加详情深链」一节。

## 测试

`_tools/_people-preview/` 下有 9 套回归（合计 **335 项**）+ 若干专门验证脚本，全部要起本地服务：

```bash
node _tools/_people-preview/serve.js 4321     # 另开终端（预览页用）
# 或直接对正式页： node _tools/_serve-source.js 4322 → http://127.0.0.1:4322/people/

export NODE_PATH="C:/Users/LEGION/AppData/Roaming/npm/node_modules"
export MSYS_NO_PATHCONV=1                     # ⚠️ Git Bash 不加这个，/people/ 会被当路径转换

node _tools/_mktoken.cjs                      # ⚠️ record / edit / enhance 三套需要它先自签 _token.tmp

for t in cloud unlock lock hidden record edit hash enhance acg; do
  node "_tools/_people-preview/_test-b-$t.js"
done

node _tools/_people-preview/_verify-rank.js        # 排位 + 点赞（15 项）
node _tools/_people-preview/_verify-zero.js        # 零热度状态体检（9 项）
node _tools/_people-preview/_verify-degraded.js    # 云端不可达（降级路径，6 项）
node _tools/_people-preview/_verify-upload-naming.js  # 上传文件名不互相覆盖（10 项）
node _tools/_people-preview/_verify-priv-save.js   # 私密人物保存不走 pub（15 项）
node _tools/_people-preview/_verify-photodel.js    # 删除路由的四道护栏 + 端到端（21 项，需要 token）
```

覆盖：云端数据/详情页/灯箱 · 解锁链路与 SALT 根因 · 锁定功能 · 隐藏人物 · 双记录区与 Markdown ·
三段式编辑与上传面板 · 深链 · 排位排序与点赞链路 · **空数据/降级路径** ·
**上传命名不覆盖** · **私密人物保存** · **删除路由护栏** · **三次元/二次元双面切换（`_test-b-acg.js` 全离线：拦截 `/api/**` 用 fixture，不碰云端）**。

⚠️ **`_verify-degraded.js` 不能省**：它用 `page.route` 把云函数整个 `abort()`，断言
「无未捕获异常 + 明确提示 + 0 张卡片 + 搜不到任何人物姓名」。
删掉降级快照的那一刻，就是它第一次抓出了「N=0 时取模算出 NaN → 脚本当场挂掉」这个隐形 bug
（有兜底数据垫着时永远走不到）。详见 `_tools/_people-design-notes.md` 阶段 7。

**换目标页**：设 `PEOPLE_BASE=http://127.0.0.1:4322 PEOPLE_PAGE=/people/index.html` 即可对正式页跑同一套。
⚠️ 环境变量约定是「`PEOPLE_BASE` 源 + `PEOPLE_PAGE` 路径」，**不是**一个完整 URL —— 写错会拼成
`http://127.0.0.1:4321http://127.0.0.1:4322/...` 报 `Cannot navigate to invalid URL`（踩过）。
⚠️ 跑构建产物时端口仍要用 **4322**（CloudBase 安全域名白名单只有 4321/4322，换端口会让签名图被 CORS 拦成破图）。

⚠️ **60 秒去重窗口会造成「假红」**：连着跑两轮时，上一轮的点赞仍在窗口内 → 断言「计数 +1」必然失败。
正解是用「本轮没赞过的那张」来断言，或改断言不变量（而不是改产品）。

## 已知边界

- **云端是唯一副本**：没有降级快照（原因见文首）。云端挂了这一页就明确显示「暂时不可达」，不会给一份假数据
- ✅ **删除照片是真删**（2026-10-01 改）—— 在编辑面板里删一张，云存储里的文件（含缩略图）会被**永久删除，不可恢复**。
  流程是「先摘清单（`/people/ops`，带 rev）→ 成功后再调 `/people/photodel` 删对象」，
  **顺序不能反**：反过来的话删成功但摘清单失败会让清单指向不存在的文件（破图）；现在这个顺序最坏只留个孤儿（无害）。
  访客手里的旧链接立即失效（不再是最迟 24h）。
  > 为什么改成真删：原来「只摘清单、文件永远留着」，靠一个「桶里有、清单没引用就删」的批处理脚本定期清。
  > 但那个判据有**消除不掉的盲区** —— 私密人物的写真路径存在密文里，脚本读不到，
  > 会把**还在用**的文件判成孤儿（2026-10-01 实测误报过一次）。改成页面真删后，
  > 判据变成「管理员在某个人的照片列表里点了删除」，**语义明确、零推断**。
- **上传中断/失败会留 0 字节残file**（正常的照片不会）
- **照片的公开/私密不能切换** —— 加密方式不同（混淆 vs AES），必须重新上传
- 首屏轮播与随机滚动窗**排除私密人物**（那是「公开展示窗口」，不能让访客看出还有谁）
