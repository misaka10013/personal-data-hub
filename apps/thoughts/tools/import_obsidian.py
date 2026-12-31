# -*- coding: utf-8 -*-
"""把 Obsidian「01-指令区」导入成思想集的 seed.json

用法（在 source/thoughts 目录下）：
    python tools/import_obsidian.py
    python tools/import_obsidian.py --root "D:/path/to/Obsidion/01-指令区" --out data/seed.json

映射规则
--------
一个文件            -> 一个主题节点（kind=topic），条目用 abstracts 归属过去
一条 `###` 标题块    -> 一个节点（title / summary / content）
`## 🟢 我相信`       -> status=settled
`## 🟡 我动摇`       -> status=doubting
`## ⚫ 我不再信`     -> status=dropped
`## 🤔 未成熟`       -> status=doubting（thoughts/2 起三态，「待解」并入「存疑」）
`## 📚 书摘素材`     -> kind=source（别人的话，别当成他的信念）
`## 📁 成长经历档案` -> kind=fact（关于我的事实，不是主张）
禁令/红线/许可表格行 -> kind=rule
`## 复审记录/相关笔记/变更记录` -> 跳过

不导：`15废止/`（历史存档，内容已迁移，单文件 98 条会重复）、
`12现目标/`（旧项目清单，无结构）、`📇MOC`（索引）。

布局：Masonry 三列。315 张卡需要约 9.5M px²，视口只有 1.3M，
方格货架排列会浪费 2.5 倍面积，导致「适应视图」直接掉进点阵。
"""
import io, os, re, json, math, hashlib, argparse, collections, datetime

SKIP_DIRS = {"15废止", "12现目标"}
SKIP_SEC = {"复审记录", "相关笔记", "变更记录", "去向映射", "使用方式速记", "📜 原始归档"}

SEC_RULES = [
    (r"不再信|已弃", "dropped"),
    (r"动摇", "doubting"),
    (r"未成熟|待思考", "doubting"),
    (r"摘录|书摘|素材|残片", "source"),
    (r"成长经历|性质=数据", "fact"),
    (r"我相信|核心信条", "settled"),
]
DIR_DEFAULT = {
    "11用户心论": ("settled", "claim"),
    "13方法论": ("settled", "method"),
}

COLORS = ["rose", "amber", "sky", "mint", "lilac", "sand"]
CW, CH = 220, 134
COLS_PER_ROW = 6
TOPIC_H = 84
PADX, PADY = 32, 20
GAP_X, GAP_Y = 80, 60
N_COL = 3


def short_id(prefix, *parts):
    return prefix + hashlib.sha1("|".join(parts).encode("utf-8")).hexdigest()[:10]


def clean_sec(s):
    return re.sub(r"^[#\s]+", "", s).strip()


def kind_of_sec(sec):
    for pat, st in SEC_RULES:
        if re.search(pat, sec):
            return st
    return None


def summarise(body, limit=64):
    t = body
    t = re.sub(r"^>.*$", "", t, flags=re.M)          # 引用块是 AI 批注，不进摘要
    t = re.sub(r"```[\s\S]*?```", "", t)
    t = re.sub(r"^#{1,6}\s.*$", "", t, flags=re.M)
    t = re.sub(r"^\s*\|.*$", "", t, flags=re.M)      # 表格整行丢掉，别把 | 拼成句子
    t = re.sub(r"^\s*[-*+]\s+", "", t, flags=re.M)
    t = re.sub(r"^\s*\d+\.\s+", "", t, flags=re.M)
    t = re.sub(r"\[\[([^\]|]+)(\|[^\]]+)?\]\]", r"\1", t)
    t = re.sub(r"\*\*([^*]+)\*\*", r"\1", t)
    t = re.sub(r"\[(待复核|重复|待归类|已归档)\]", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    if not t:
        return ""
    parts = [p.strip() for p in re.split(r"(?<=[。！？；])", t) if p.strip()]
    if not parts:
        return ""
    m, i = parts[0], 1
    while len(m) < 14 and i < len(parts) and i < 3:
        m += parts[i]
        i += 1
    if len(m) > limit:
        m = m[:limit].rstrip() + "…"
    return m


def iso(datestr):
    if not datestr:
        return None
    m = re.match(r"(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?", datestr)
    if not m:
        return None
    return "%s-%s-%sT%s:%s:00+08:00" % (
        m.group(1), m.group(2).zfill(2), m.group(3).zfill(2),
        (m.group(4) or "00").zfill(2), (m.group(5) or "00").zfill(2))


def parse_file(path, rel):
    s = io.open(path, encoding="utf-8", errors="ignore").read()
    lines = s.split("\n")

    fm = {}
    if lines and lines[0].strip() == "---":
        for i in range(1, min(len(lines), 40)):
            if lines[i].strip() == "---":
                break
            m = re.match(r"^([a-zA-Z_]+):\s*(.*)$", lines[i])
            if m:
                fm[m.group(1)] = m.group(2).strip().strip('"')

    sections, cur = [], ("(文件头)", [])
    for ln in lines:
        m2 = re.match(r"^## (.+)$", ln)
        if m2:
            sections.append(cur)
            cur = (m2.group(1).strip(), [])
        else:
            cur[1].append(ln)
    sections.append(cur)

    entries = []
    dir_default = DIR_DEFAULT.get(rel.split("/")[0] if "/" in rel else "", ("settled", "claim"))
    for sec, body in sections:
        sec_clean = clean_sec(sec)
        if any(sec_clean.startswith(k) for k in SKIP_SEC) or sec_clean in SKIP_SEC:
            continue
        cls = kind_of_sec(sec_clean)
        sec_kind = None
        if cls is None:
            # 方法论等文件的 ## 是内容章节，不是状态分区 —— 按目录默认，别丢内容
            cls, sec_kind = dir_default

        blocks, cur_h, cur_b = [], None, []
        for ln in body:
            m3 = re.match(r"^### (.+)$", ln)
            if m3:
                if cur_h is not None:
                    blocks.append((cur_h, cur_b))
                cur_h, cur_b = m3.group(1).strip(), []
            elif cur_h is not None:
                cur_b.append(ln)
        if cur_h is not None:
            blocks.append((cur_h, cur_b))

        for h, b in blocks:
            entries.append({"heading": h, "body": "\n".join(b).strip(),
                            "sec": sec_clean, "cls": cls, "kind": sec_kind})

        if not blocks:
            for ln in body:
                mt = re.match(r"^\s*-\s*\[[ xX]\]\s*(.+)$", ln)
                if mt:
                    txt = mt.group(1).strip()
                    if len(txt) > 3 and "审核时如有" not in txt:
                        entries.append({"heading": txt[:60], "body": "", "sec": sec_clean,
                                        "cls": cls, "kind": sec_kind})

            # 表格行只对禁令/红线/许可类分区当条目 —— 其它表格多是映射表和统计表
            if re.search(r"禁止|红线|许可|规则|令牌", sec_clean):
                rows = [ln for ln in body if ln.strip().startswith("|")]
                for r in rows:
                    if re.match(r"^\s*\|[\s:|-]+\|\s*$", r):
                        continue
                    cells = [c.strip() for c in r.strip().strip("|").split("|")]
                    if len(cells) < 2 or not cells[0]:
                        continue
                    head = re.sub(r"^[^\w\u4e00-\u9fff]+", "", cells[0]).strip()
                    if not head or len(head) < 4:
                        continue
                    extra = " · ".join(c for c in cells[1:] if c)
                    entries.append({"heading": head, "body": extra, "sec": sec_clean,
                                    "cls": cls, "kind": "rule"})

            for ln in body:
                mt = re.match(r"^\s*\d+\.\s+\*\*(.+?)\*\*\s*[—\-:：]?\s*(.*)$", ln)
                if mt:
                    entries.append({"heading": mt.group(1).strip(), "body": mt.group(2).strip(),
                                    "sec": sec_clean, "cls": cls, "kind": sec_kind})

    return fm, sections, entries


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=r"D:/1/coding/Obsidion/01-指令区")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                                  "..", "data", "seed.json"))
    args = ap.parse_args()

    themes, thoughts = [], []
    for dp, dns, fns in os.walk(args.root):
        dns[:] = sorted(d for d in dns if not d.startswith("."))
        rel_dir = os.path.relpath(dp, args.root).replace("\\", "/")
        if rel_dir.split("/")[0] in SKIP_DIRS:
            continue
        for fn in sorted(fns):
            if not fn.endswith(".md") or fn.startswith("📇") or fn.startswith("MOC"):
                continue
            path = os.path.join(dp, fn)
            rel = os.path.relpath(path, args.root).replace("\\", "/")
            fm, sections, entries = parse_file(path, rel)
            entries = [e for e in entries
                       if "[[" not in e["heading"] and "]]" not in e["heading"]
                       and re.search(r"[\w\u4e00-\u9fff]", e["heading"])]
            if not entries:
                continue
            tid = short_id("t_", "theme:" + rel)
            themes.append({"id": tid, "name": fm.get("title") or fn[:-3], "file": rel,
                           "core_claim": fm.get("core_claim", ""),
                           "created": fm.get("created", ""), "n": len(entries)})
            for e in entries:
                st, kind = e["cls"], (e.get("kind") or "claim")
                if st == "source":
                    kind, st = "source", "settled"
                elif st == "fact":
                    kind, st = "fact", "settled"
                thoughts.append({
                    "id": short_id("t_", rel + "#" + e["heading"]),
                    "title": e["heading"],
                    "summary": summarise(e["body"]),
                    "content": e["body"],
                    "status": st or "doubting",
                    "kind": kind,
                    "theme": tid,
                    "origin": {"file": rel, "heading": e["heading"], "section": e["sec"]},
                })

    by_theme = collections.defaultdict(list)
    for t in thoughts:
        by_theme[t["theme"]].append(t)

    COL_W = COLS_PER_ROW * CW + PADX * 2
    for i, th in enumerate(themes):
        th["color"] = COLORS[i % len(COLORS)]
        th["items"] = by_theme.get(th["id"], [])
        th["w"] = COL_W
        th["h"] = max(1, math.ceil(len(th["items"]) / COLS_PER_ROW)) * CH + TOPIC_H + PADY * 2

    col_y = [0] * N_COL
    for th in sorted(themes, key=lambda t: -t["h"]):
        ci = col_y.index(min(col_y))
        th["ox"], th["oy"] = ci * (COL_W + GAP_X), col_y[ci]
        col_y[ci] += th["h"] + GAP_Y

    out_thoughts, out_rels = [], []
    for th in themes:
        st = iso(th.get("created", "")) or "2026-04-19T00:00:00+08:00"
        out_thoughts.append({
            "id": th["id"], "title": th["name"], "summary": th["core_claim"], "content": "",
            "status": "settled", "kind": "topic",
            "origin": {"file": th["file"]},
            "layout": {"x": round(th["ox"] + th["w"] / 2, 1),
                       "y": round(th["oy"] + PADY + TOPIC_H / 2, 1), "color": th["color"]},
            "created_at": st, "updated_at": st, "revisions": [],
        })
        for i, it in enumerate(th["items"]):
            r, c = divmod(i, COLS_PER_ROW)
            it["layout"] = {
                "x": round(th["ox"] + PADX + c * CW + CW / 2, 1),
                "y": round(th["oy"] + PADY + TOPIC_H + r * CH + CH / 2, 1),
                "color": th["color"],
            }
            # 白名单输出：theme 是排版用的中间态，坐标已经表达了，
            # 写进文件只会让契约多一个没人认的字段
            out_thoughts.append({
                "id": it["id"], "title": it["title"], "summary": it["summary"],
                "content": it["content"], "status": it["status"], "kind": it["kind"],
                "origin": it["origin"], "layout": it["layout"],
            })
            out_rels.append({"id": "r_abs_" + it["id"][2:], "from": it["id"], "to": th["id"],
                             "type": "abstracts", "note": "",
                             "created_at": "2026-04-19T00:00:00+08:00"})

    # 主题之间的 relates：来自「## 相关笔记」里的 [[双链]]
    byname = {th["file"].split("/")[-1][:-3]: th["id"] for th in themes}
    pairs = set()
    for th in themes:
        s = io.open(os.path.join(args.root, th["file"]), encoding="utf-8", errors="ignore").read()
        m = re.search(r"^## 相关笔记([\s\S]*?)(?=^## |\Z)", s, re.M)
        if not m:
            continue
        for link in re.findall(r"\[\[([^\]|]+)", m.group(1)):
            tid = byname.get(link.strip())
            if tid and tid != th["id"]:
                pairs.add(tuple(sorted([th["id"], tid])))
    for a, b in sorted(pairs):
        out_rels.append({"id": "r_rel_%s_%s" % (a[2:8], b[2:8]), "from": a, "to": b,
                         "type": "relates", "note": "",
                         "created_at": "2026-04-19T00:00:00+08:00"})

    seed = {
        "schema": "thoughts/1",
        "exported_at": datetime.datetime.now().astimezone().replace(microsecond=0).isoformat(),
        "thoughts": out_thoughts,
        "relations": out_rels,
        "settings": {"density": "title", "minimap": True},
    }

    out = os.path.abspath(args.out)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    io.open(out, "w", encoding="utf-8", newline="\n").write(
        json.dumps(seed, ensure_ascii=False, indent=1))

    kinds = collections.Counter(t["kind"] for t in out_thoughts)
    sts = collections.Counter(t["status"] for t in out_thoughts)
    print("写入 %s" % out)
    print("节点 %d（主题 %d） / 关系 %d" % (len(out_thoughts), len(themes), len(out_rels)))
    print("类型：%s" % dict(kinds))
    print("状态：%s" % dict(sts))
    print("画布 %dx%d（列高 %s）" % (N_COL * COL_W + (N_COL - 1) * GAP_X, max(col_y),
                                   [round(v) for v in col_y]))


if __name__ == "__main__":
    main()
