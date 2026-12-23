#!/usr/bin/env python3
"""
临界 B 点 · UZI-Skill 外挂排雷与缩圈调度器 (uzi_selector.py)
===================================================================
定位铁律（纯外挂、零侵入、绝不污染耿鬼纯趋势观测台）：
1. 只做「买前排雷 + 多选一缩圈」，绝不做「买后信仰 / 扛单理由」；
2. 进场位、止损价 (stopPrice)、Avalon 以损定仓与大盘 4D 门控 100% 锁死原趋势系统；
3. 禁用 UZI 66 位评委综合平均分与 DCF 目标价，只提取与趋势交易同频的 4 个切片：
   - 切片① 硬雷一票否决（trap-detector 8 信号 + 15 日财报/解禁/减持/立案事件窗）
   - 切片② 资金与辨识度（lhb-analyzer + F 组游资席位 + 同板块辨识度排名）
   - 切片③ 趋势/催化共振（D 组技术趋势 + B/H/I 组催化逻辑，A/E 价投仅加分不扣分）
   - 切片④ 同日多选一横向 PK（--versus 相对排序与淘汰理由）
4. 自动维护 20 交易日影子对照账本 (uzi_shadow_log.csv)，用实证数据检验外挂有效性。
"""

import argparse
import csv
import datetime as dt
import json
import pathlib
import re
import sys
from typing import Any, Optional

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
OBS_DIR = SCRIPT_DIR.parent
REPO_ROOT = OBS_DIR.parent
DATA_DIR = OBS_DIR / "data"

SECTORS_JSON = DATA_DIR / "sectors_bundle.json"
REVIEWS_JSON = DATA_DIR / "reviews_bundle.json"
PORTAL_JSON = DATA_DIR / "portal_bundle.json"
UZI_OVERLAY_JSON = DATA_DIR / "uzi_overlay.json"
UZI_SHARDS_JSON = DATA_DIR / "uzi_shards.json"
UZI_SHADOW_CSV = DATA_DIR / "uzi_shadow_log.csv"
UZI_PROMPT_TXT = OBS_DIR / "prompts" / "uzi_bpoint_screen_task.txt"
PAGES_BASE_URL = "https://puddingtower.github.io/trend-trading-backtest"

SECRET_RE = re.compile(
    r"(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,})"
)

SHADOW_FIELDS = [
    "trade_date",
    "code",
    "name",
    "sector_name",
    "sector_cell",
    "signal",
    "close_t0",
    "stop_price",
    "stop_pct",
    "space_rr",
    "veto_flag",
    "versus_rank",
    "bucket",
    "event_risk",
    "capital_tag",
    "one_line_verdict",
    "ret_5d_pct",
    "ret_10d_pct",
    "ret_20d_pct",
    "stop_hit_5d",
    "stop_hit_10d",
    "updated_at",
]

SIGNAL_PRIORITY = {"PRE_B": 0, "B1": 1, "B2": 2}
SECTOR_CELL_PRIORITY = {6: 0, 5: 1, 9: 2}
ALLOWED_VETO = {"green", "yellow", "red"}
FORBIDDEN_KEYS = {
    "dcfTargetPrice",
    "intrinsicValue",
    "targetPriceUzi",
    "buyRating",
    "composite66Score",
    "compositeScore",
    "overallScore66",
}


def _now_bj_iso() -> str:
    return dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")


def _assert_no_secrets(text: str, label: str = "payload") -> None:
    if SECRET_RE.search(text or ""):
        raise ValueError(f"Secret-like token detected in {label}; aborted!")


def _read_json(path: pathlib.Path, default=None):
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _clean_name(name: str) -> str:
    return re.sub(r"\s+", "", str(name or ""))


def _extract_gate_context(reviews_obj: dict = None, portal_obj: dict = None) -> dict:
    reviews_obj = reviews_obj or {}
    portal_obj = portal_obj or {}
    sub = reviews_obj.get("subagentOpinions") or {}
    op_date = sorted(sub.keys())[-1] if sub else ""
    op_a = (sub.get(op_date) or {}).get("883421") or {}
    sys2 = op_a.get("sys2") or {}
    pos_cap = str(sys2.get("posCap") or portal_obj.get("regimeTag") or "常规观察")
    regime_tag = str(portal_obj.get("regimeTag") or pos_cap)
    consensus = str(op_a.get("consensus") or portal_obj.get("summary") or "")

    hard_ban_markers = ("0% 强制空仓", "强制 0%", "HARD_BUY_BAN", "千股跌停", "硬性禁买")
    allow_new_long = not any(m in pos_cap or m in regime_tag for m in hard_ban_markers)
    return {
        "date": op_date or str(portal_obj.get("tradeDate") or ""),
        "posCap": pos_cap,
        "regimeTag": regime_tag,
        "allowNewLong": allow_new_long,
        "consensus": consensus,
    }


def select_candidates(
    sectors_obj: dict,
    reviews_obj: dict = None,
    portal_obj: dict = None,
    max_candidates: int = 5,
    min_rr: float = 2.0,
) -> dict:
    """
    从 sectors_bundle.json 执行趋势前置硬滤，把每日信号池压缩至 2-5 只最值得 UZI 排雷缩圈的临界票。
    规则：
      1. 严格剔除 S 卖点；
      2. 仅保留 spaceRR >= min_rr（默认 2.0:1）；
      3. 优先序：PRE_B（盘后筹备次日挂单）> B1（刚突破）> B2（破底翻）；
      4. 板块优先序：#6 皇冠 > #5 双临界 > #9 主升 > 其他板块；
      5. 同级按空间盈亏比 spaceRR 降序、涨幅降序；
      6. 若大盘 4D/2.0 阀门为强制空仓禁买，标记 skipRecommended=True。
    """
    sectors_obj = sectors_obj or {}
    trade_date = str(sectors_obj.get("tradeDate") or "")
    pool = list(sectors_obj.get("stockPool") or [])
    gate = _extract_gate_context(reviews_obj, portal_obj)

    eligible = []
    excluded = []
    for raw in pool:
        sig = str(raw.get("signal") or "").upper()
        code = str(raw.get("code") or "").strip()
        name = _clean_name(raw.get("name"))
        if sig not in SIGNAL_PRIORITY:
            continue
        rr = float(raw.get("spaceRR") or 0.0)
        sec_cell = int(raw.get("sectorCellNo") or 0)
        close = float(raw.get("close") or 0.0)
        stop_price = float(raw.get("stopPrice") or 0.0)
        stop_pct = float(raw.get("stopPct") or 0.0)
        trigger_price = float(raw.get("triggerPrice") or close)
        chg_pct = float(raw.get("chgPct") or 0.0)

        item = {
            "code": code,
            "symbol": str(raw.get("symbol") or ""),
            "name": name,
            "sectorCode": str(raw.get("sectorCode") or ""),
            "sectorName": str(raw.get("sectorName") or ""),
            "sectorCellNo": sec_cell,
            "cellNo": int(raw.get("cellNo") or 0),
            "signal": sig,
            "signalLabel": str(raw.get("signalLabel") or sig),
            "board": str(raw.get("board") or "main"),
            "boardLabel": str(raw.get("boardLabel") or "主板"),
            "close": round(close, 2),
            "chgPct": round(chg_pct, 2),
            "triggerPrice": round(trigger_price, 2),
            "stopPrice": round(stop_price, 2),
            "stopPct": round(stop_pct, 2),
            "spaceRR": round(rr, 2),
            "sysVerdict": str(raw.get("sysVerdict") or ""),
        }

        if rr < float(min_rr):
            excluded.append(
                {
                    "code": code,
                    "name": name,
                    "signal": sig,
                    "sectorName": item["sectorName"],
                    "sectorCellNo": sec_cell,
                    "spaceRR": item["spaceRR"],
                    "reason": f"空间盈亏比 {item['spaceRR']:.2f}:1 < {min_rr:.1f}:1 门槛",
                }
            )
            continue
        eligible.append(item)

    def _rank_key(x: dict):
        in_priority_sec = 0 if x["sectorCellNo"] in SECTOR_CELL_PRIORITY else 1
        return (
            in_priority_sec,
            SIGNAL_PRIORITY.get(x["signal"], 9),
            SECTOR_CELL_PRIORITY.get(x["sectorCellNo"], 9),
            -x["spaceRR"],
            -x["chgPct"],
        )

    eligible.sort(key=_rank_key)
    selected = eligible[: max(1, int(max_candidates))]
    for idx, item in enumerate(selected, start=1):
        item["preRank"] = idx
        sec_tag = f"#{item['sectorCellNo']}" if item["sectorCellNo"] else "普通"
        item["selectReason"] = (
            f"{item['signal']} · {item['sectorName']}({sec_tag}) · 盈亏比 {item['spaceRR']:.2f}:1"
        )

    for overflow in eligible[max(1, int(max_candidates)) :]:
        excluded.append(
            {
                "code": overflow["code"],
                "name": overflow["name"],
                "signal": overflow["signal"],
                "sectorName": overflow["sectorName"],
                "sectorCellNo": overflow["sectorCellNo"],
                "spaceRR": overflow["spaceRR"],
                "reason": f"超出单批上限 ({max_candidates} 只)，按板块与信号优先度顺延",
            }
        )

    return {
        "tradeDate": trade_date,
        "generatedAt": _now_bj_iso(),
        "rules": {
            "maxCandidates": int(max_candidates),
            "minSpaceRR": float(min_rr),
            "signalPriority": ["PRE_B", "B1", "B2"],
            "sectorPriority": [6, 5, 9],
        },
        "gate": gate,
        "skipRecommended": not gate["allowNewLong"],
        "candidates": selected,
        "excluded": excluded,
        "counts": {
            "rawPoolTotal": len(pool),
            "rawBuySignals": sum(1 for x in pool if str(x.get("signal") or "").upper() in SIGNAL_PRIORITY),
            "selected": len(selected),
            "excluded": len(excluded),
        },
    }


def _ticker_with_suffix(code: str) -> str:
    c = str(code or "").strip()
    if "." in c:
        return c
    if c.startswith(("6", "9")):
        return f"{c}.SH"
    if c.startswith(("0", "3")):
        return f"{c}.SZ"
    if c.startswith(("4", "8")):
        return f"{c}.BJ"
    return c


def generate_gemini_prompt(selection: dict, include_publish_contract: bool = True) -> str:
    """生成可直接贴入 Gemini Task (Carbon) 沙箱的 UZI-Skill 排雷缩圈任务指令。"""
    trade_date = selection.get("tradeDate") or dt.date.today().isoformat()
    gate = selection.get("gate") or {}
    candidates = selection.get("candidates") or []
    tickers = [_ticker_with_suffix(c["code"]) for c in candidates]
    ticker_args = " ".join(tickers)

    cand_lines = []
    for c in candidates:
        cand_lines.append(
            f"- {c['code']} ({_ticker_with_suffix(c['code'])}) {c['name']} | "
            f"{c['signalLabel']} | 板块:{c['sectorName']}(#{c['sectorCellNo']}) | "
            f"收盘:{c['close']} 触发:{c['triggerPrice']} 止损:{c['stopPrice']}(-{c['stopPct']}%) | "
            f"盈亏比:{c['spaceRR']}:1 | K线图: {PAGES_BASE_URL}/observatory/visual_cards/card_{c['code']}.png"
        )
    cand_block = "\n".join(cand_lines) if cand_lines else "- （当日无满足前置硬滤的临界候选票）"

    publish_section = ""
    if include_publish_contract:
        publish_section = f"""
### 第三步：零密钥自动回写烛台簿（与现有云端发布链完全复用）

1. 将第二步校验通过的完整 JSON 写入新建私有 Google Docs，文档名固定为：
   `GengguiObservatoryReview_{trade_date}_uzi`
2. 严禁共享该文档、严禁在内容中出现任何 Token/Cookie/密钥、严禁执行 `git push`。
3. 既有 `GengguiObservatoryAutoPublisher` 将在 5 分钟内自动收割并触发 GitHub Actions，只更新 `observatory/data/uzi_overlay.json`、`observatory/data/uzi_shards.json`、`observatory/data/uzi_shadow_log.csv`、`uzi.html` 与 `index.html`（**绝不修改纯趋势 `genggui.html` 观测台**）。
"""

    prompt = f"""目标：对 **{trade_date}** 由趋势系统前置硬滤出的 **{len(candidates)} 只临界 B 点候选股** 执行「高清 K 线视觉二审 + UZI 口径买前排雷 + 多选一缩圈」单批分析（全程只读公开静态资源与 Google Search，严禁 `git clone` 或执行任何下载脚本）。

### 铁律边界（违反即判定任务失败）
1. **定位铁律**：本次分析仅为趋势系统的**买前排雷与相对排序外挂**，绝不用于买后扛单。**严禁输出或引用 DCF 内在价值、目标价、买入评级、66 位评委综合平均分**。
2. **禁止覆写趋势参数**：每只票的 `close / triggerPrice / stopPrice / spaceRR` 由趋势系统锁死，严禁建议放宽止损或越过大盘仓位阀门（当日大盘状态：`{gate.get('regimeTag', '常规')}` / `{gate.get('posCap', '--')}`）。
3. **只读免授权铁律**：严禁 `git clone`、严禁 `rm -rf`、严禁执行任何外部仓库 Python 脚本；仅通过只读 `curl -fsSL` 下载云端预渲染好的 K 线 PNG 卡片与评审口径，结合 **Google Search** 实时检索近 60 天公告、减持、解禁、司法拍卖、立案问询、业绩雷窗与龙虎榜席位。
4. **流派约束**：只采用 **D 组（技术趋势：利弗莫尔/米内尔维尼/达瓦斯）**、**F 组（A 股游资/龙虎榜）** 与 **B/H/I 组（成长/产业链催化卡位）** 视角；**严禁因 A/E 价值派嫌估值贵而扣分或否决趋势突破票**。
5. **去 AI 腔**：结论只写事实、数据、日期、席位与逻辑，禁用“基本面良好 / 前景广阔 / 值得关注 / 综上所述”等空话。

### 今日待审临界候选清单（{trade_date}，共 {len(candidates)} 只）
{cand_block}

### 第一步：拉取云端预渲染 K 线卡片并执行 4 切片排雷 + 视觉二审
1. 仅使用只读 `curl -fsSL` 下载上述每只标的对应的预渲染 PNG 卡片（以及口径文档 `{PAGES_BASE_URL}/observatory/visual_cards/visual_critic_rubric.md`）到 `/tmp/vc_manual/`，逐张原生多模态读图评定 `visualCritic`（`A / B / C / TOXIC`）。
2. 对上述 {len(candidates)} 只候选逐一使用 **Google Search** 核查近 60 天硬事实：
   - 切片① 硬雷一票否决（大股东减持/司法拍卖/限售解禁/立案问询/ST退市风险/近15-30日财报雷窗与杀猪盘特征）；
   - 切片② 资金与辨识度（近30日龙虎榜席位、机构/游资属性、同板块辨识度排名）；
   - 切片③ 趋势/催化共振（D 组趋势形态与量价 + B/H/I 组产业链催化或业绩拐点）；
   - 切片④ 同批横向对决排序 `versusRank`（视觉 `TOXIC` 毒图强制踢出前二顺位）。

### 第二步：严格按以下 JSON 契约输出最终结果（不要包 Markdown 之外的多余闲聊）
```json
{{
  "date": "{trade_date}",
  "uziOverlay": {{
    "tradeDate": "{trade_date}",
    "runMode": "lite_batch_4slice",
    "skillVersion": "UZI-Skill v3.9.4",
    "gateSnapshot": "{gate.get('regimeTag', '')}",
    "headline": "一句话概括今日排雷与缩圈结论（例：5只筛出2绿2黄1红，优先看XX与XX，剔除XX解禁雷）",
    "versusSummary": "2-3句讲清横向PK第一名胜出理由、后排淘汰理由，不写目标价和66人总分",
    "topPicks": ["代码1", "代码2"],
    "items": [
      {{
        "code": "600221",
        "name": "海航控股",
        "vetoFlag": "green | yellow | red",
        "vetoLabel": "🟢 通过 | 🟡 事件留意 | 🔴 硬雷剔除",
        "versusRank": 1,
        "trapScore": 9,
        "trapSignalsHit": ["如无则空数组 []，命中则写具体信号与来源"],
        "eventWindow15d": "未来15-30天财报/解禁/减持/立案核查结果，无则写‘近30日无重大解禁/减持/财报雷’",
        "capitalTag": "机构主导 | 格局游资 | 机构+游资合力 | 一日游警告 | 无近期龙虎榜",
        "lhbSummary": "近30日上榜次数、买卖主力席位、同板块辨识度排名；无上榜则如实写无近期龙虎榜",
        "catalystOneLine": "一句话说明本轮B点背后的真实催化/业绩拐点/产业链卡位，无明显催化如实写‘纯技术资金博弈，暂缺基本面催化’",
        "schoolD": "D组趋势派（米内尔维尼/利弗莫尔）一句话形态与量价校验",
        "schoolF": "F组游资派一句话筹码与板块辨识度校验",
        "narrativeTag": "产业链卡位 | 业绩拐点 | 涨价周期 | 政策催化 | 消费复苏 | 纯技术博弈",
        "eliminateOrKeepReason": "相对同日其他候选保留或淘汰的核心一句理由",
        "visualCritic": {{
          "chartGrade": "A | B | C | TOXIC",
          "patternTags": ["窄箱缩量蓄势", "周线右侧共振"],
          "trapVisualCue": "无明显毒图瑕疵 | 近5日多次长上影滞涨",
          "overheadResistancePct": 12.5,
          "volumeShape": "回调缩量+温和放量 | 放量滞涨 | 缩量虚涨",
          "verdictOneLine": "引用K线卡片真实结构的一句评语(<=45字)"
        }},
        "dataGaps": ["如某数据源降级/缺失，如实列出，否则 []"]
      }}
    ]
  }}
}}
```
{publish_section}"""
    return prompt.strip() + "\n"


ALLOWED_CHART_GRADES = {"A", "B", "C", "TOXIC"}


def _sanitize_visual_critic(raw_vc: Any) -> Optional[dict]:
    if not isinstance(raw_vc, dict) or not raw_vc:
        return None
    grade = str(raw_vc.get("chartGrade") or "").strip().upper()
    if grade not in ALLOWED_CHART_GRADES:
        return None
    tags = raw_vc.get("patternTags")
    if not isinstance(tags, list):
        tags = [str(tags)] if tags else []
    ov = raw_vc.get("overheadResistancePct")
    try:
        ov_val = round(float(ov), 1) if ov is not None and str(ov).strip() != "" else None
    except (TypeError, ValueError):
        ov_val = None
    verdict = str(raw_vc.get("verdictOneLine") or "").strip()[:120]
    return {
        "chartGrade": grade,
        "patternTags": [str(x).strip()[:24] for x in tags if str(x).strip()][:5],
        "trapVisualCue": str(raw_vc.get("trapVisualCue") or "无明显毒图瑕疵").strip()[:80],
        "overheadResistancePct": ov_val,
        "volumeShape": str(raw_vc.get("volumeShape") or "").strip()[:40],
        "verdictOneLine": verdict,
    }


def _sanitize_item(raw_item: dict, pool_by_code: dict, fallback_rank: int) -> dict:
    item = {k: v for k, v in (raw_item or {}).items() if k not in FORBIDDEN_KEYS}
    code = str(item.get("code") or "").strip().split(".")[0]
    src = pool_by_code.get(code) or {}

    veto = str(item.get("vetoFlag") or "yellow").strip().lower()
    if veto not in ALLOWED_VETO:
        veto = "yellow"
    default_labels = {
        "green": "🟢 通过",
        "yellow": "🟡 事件留意",
        "red": "🔴 硬雷剔除",
    }
    try:
        v_rank = int(item.get("versusRank") or fallback_rank)
    except (TypeError, ValueError):
        v_rank = fallback_rank
    try:
        trap_score = int(item.get("trapScore")) if item.get("trapScore") is not None else None
    except (TypeError, ValueError):
        trap_score = None

    signals_hit = item.get("trapSignalsHit")
    if not isinstance(signals_hit, list):
        signals_hit = [str(signals_hit)] if signals_hit else []
    data_gaps = item.get("dataGaps")
    if not isinstance(data_gaps, list):
        data_gaps = [str(data_gaps)] if data_gaps else []

    return {
        "code": code,
        "name": _clean_name(src.get("name") or item.get("name") or code),
        "sectorName": str(src.get("sectorName") or item.get("sectorName") or ""),
        "sectorCellNo": int(src.get("sectorCellNo") or item.get("sectorCellNo") or 0),
        "signal": str(src.get("signal") or item.get("signal") or ""),
        "signalLabel": str(src.get("signalLabel") or item.get("signalLabel") or ""),
        "board": str(src.get("board") or item.get("board") or "main"),
        "boardLabel": str(src.get("boardLabel") or item.get("boardLabel") or "主板"),
        "close": round(float(src.get("close") or item.get("close") or 0.0), 2),
        "chgPct": round(float(src.get("chgPct") or item.get("chgPct") or 0.0), 2),
        "triggerPrice": round(float(src.get("triggerPrice") or item.get("triggerPrice") or 0.0), 2),
        "stopPrice": round(float(src.get("stopPrice") or item.get("stopPrice") or 0.0), 2),
        "stopPct": round(float(src.get("stopPct") or item.get("stopPct") or 0.0), 2),
        "spaceRR": round(float(src.get("spaceRR") or item.get("spaceRR") or 0.0), 2),
        "vetoFlag": veto,
        "vetoLabel": str(item.get("vetoLabel") or default_labels[veto]),
        "versusRank": v_rank,
        "trapScore": trap_score,
        "trapSignalsHit": [str(x) for x in signals_hit if str(x).strip()],
        "eventWindow15d": str(item.get("eventWindow15d") or "待核查"),
        "capitalTag": str(item.get("capitalTag") or "无近期龙虎榜"),
        "lhbSummary": str(item.get("lhbSummary") or "未披露近期龙虎榜数据"),
        "catalystOneLine": str(item.get("catalystOneLine") or "待补充催化逻辑"),
        "schoolD": str(item.get("schoolD") or ""),
        "schoolF": str(item.get("schoolF") or ""),
        "narrativeTag": str(item.get("narrativeTag") or "未分类"),
        "eliminateOrKeepReason": str(item.get("eliminateOrKeepReason") or ""),
        "poolTier": str(item.get("poolTier") or "").strip(),
        "batchTag": str(item.get("batchTag") or "").strip(),
        "visualCritic": _sanitize_visual_critic(item.get("visualCritic")),
        "dataGaps": [str(x) for x in data_gaps if str(x).strip()],
        "reportUrl": str(item.get("reportUrl") or ""),
    }


def _classify_shadow_bucket(veto_flag: str, versus_rank: int, pool_tier: str = "") -> str:
    if veto_flag == "red":
        return "red_veto"
    if pool_tier in ("overflow_rr_pass", "low_rr_watch"):
        return "rest_pass"
    if veto_flag == "green" and versus_rank <= 2:
        return "top2_green"
    return "rest_pass"


def _upsert_shadow_log(trade_date: str, items: list, csv_path: pathlib.Path = UZI_SHADOW_CSV) -> int:
    existing = {}
    order = []
    if csv_path.exists():
        with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            for row in reader:
                key = (row.get("trade_date", "").strip(), row.get("code", "").strip())
                if key[0] and key[1]:
                    existing[key] = row
                    order.append(key)

    now_iso = _now_bj_iso()
    for it in items:
        key = (trade_date, it["code"])
        prev = existing.get(key) or {}
        row = {
            "trade_date": trade_date,
            "code": it["code"],
            "name": it["name"],
            "sector_name": it["sectorName"],
            "sector_cell": str(it["sectorCellNo"]),
            "signal": it["signal"],
            "close_t0": f"{it['close']:.2f}" if it["close"] else prev.get("close_t0", ""),
            "stop_price": f"{it['stopPrice']:.2f}" if it["stopPrice"] else prev.get("stop_price", ""),
            "stop_pct": f"{it['stopPct']:.2f}" if it["stopPct"] else prev.get("stop_pct", ""),
            "space_rr": f"{it['spaceRR']:.2f}" if it["spaceRR"] else prev.get("space_rr", ""),
            "veto_flag": it["vetoFlag"],
            "versus_rank": str(it["versusRank"]),
            "bucket": _classify_shadow_bucket(it["vetoFlag"], int(it["versusRank"]), str(it.get("poolTier") or "")),
            "event_risk": it["eventWindow15d"][:120],
            "capital_tag": it["capitalTag"][:40],
            "one_line_verdict": (it["eliminateOrKeepReason"] or it["catalystOneLine"])[:140],
            "ret_5d_pct": prev.get("ret_5d_pct", ""),
            "ret_10d_pct": prev.get("ret_10d_pct", ""),
            "ret_20d_pct": prev.get("ret_20d_pct", ""),
            "stop_hit_5d": prev.get("stop_hit_5d", ""),
            "stop_hit_10d": prev.get("stop_hit_10d", ""),
            "updated_at": now_iso,
        }
        if key not in existing:
            order.append(key)
        existing[key] = row

    csv_path.parent.mkdir(parents=True, exist_ok=True)
    with csv_path.open("w", encoding="utf-8", newline="\n") as f:
        writer = csv.DictWriter(f, fieldnames=SHADOW_FIELDS)
        writer.writeheader()
        for key in sorted(order, key=lambda k: (k[0], int(existing[k].get("versus_rank") or 99), k[1]), reverse=False):
            writer.writerow(existing[key])
    return len(order)


def refresh_shadow_outcomes(
    sectors_obj: dict = None,
    csv_path: pathlib.Path = UZI_SHADOW_CSV,
) -> dict:
    """利用 sectors_bundle.json 内已有个股日K，自动回填 5D/10D/20D 后验收益与止损触发情况。"""
    if not csv_path.exists():
        return {"rows": 0, "updated": 0}
    sectors_obj = sectors_obj if sectors_obj is not None else (_read_json(SECTORS_JSON, {}) or {})
    stock_bars = sectors_obj.get("stockBars") or {}

    rows = []
    with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))

    updated = 0
    for row in rows:
        code = row.get("code", "").strip()
        t0 = row.get("trade_date", "").strip()
        bars = stock_bars.get(code) or []
        if not bars or not t0:
            continue
        # bars format: [date, open, high, low, close, ...]
        after = [b for b in bars if str(b[0]) > t0]
        if not after:
            continue
        try:
            c0 = float(row.get("close_t0") or 0)
            stop_p = float(row.get("stop_price") or 0)
        except ValueError:
            continue
        if c0 <= 0:
            continue

        changed = False
        for horizon, col_ret in ((5, "ret_5d_pct"), (10, "ret_10d_pct"), (20, "ret_20d_pct")):
            if len(after) >= horizon and not row.get(col_ret):
                c_end = float(after[horizon - 1][4])
                row[col_ret] = f"{((c_end / c0) - 1.0) * 100.0:.2f}"
                changed = True
        if stop_p > 0:
            for horizon, col_hit in ((5, "stop_hit_5d"), (10, "stop_hit_10d")):
                if len(after) >= horizon and not row.get(col_hit):
                    hit = any(float(b[3]) <= stop_p for b in after[:horizon])
                    row[col_hit] = "1" if hit else "0"
                    changed = True
        if changed:
            row["updated_at"] = _now_bj_iso()
            updated += 1

    if updated > 0:
        with csv_path.open("w", encoding="utf-8", newline="\n") as f:
            writer = csv.DictWriter(f, fieldnames=SHADOW_FIELDS)
            writer.writeheader()
            writer.writerows(rows)
    return {"rows": len(rows), "updated": updated}


def load_shadow_summary(csv_path: pathlib.Path = UZI_SHADOW_CSV) -> dict:
    """汇总 20 交易日影子对照账本指标，用于 uzi.html 实证对照面板。"""
    if not csv_path.exists():
        return {
            "targetDays": 20,
            "loggedDays": 0,
            "totalEntries": 0,
            "groups": {},
            "rows": [],
        }

    with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))

    days = sorted({r.get("trade_date", "") for r in rows if r.get("trade_date")})

    def _agg(subset: list) -> dict:
        def _vals(col: str) -> list:
            out = []
            for r in subset:
                s = (r.get(col) or "").strip()
                if s != "":
                    try:
                        out.append(float(s))
                    except ValueError:
                        pass
            return out

        def _avg(col: str):
            vals = _vals(col)
            return round(sum(vals) / len(vals), 2) if vals else None

        def _rate(col: str):
            vals = [r.get(col, "").strip() for r in subset if (r.get(col) or "").strip() in ("0", "1")]
            if not vals:
                return None
            return round(sum(1 for v in vals if v == "1") / len(vals) * 100.0, 1)

        r5_vals = _vals("ret_5d_pct")
        win_5d = round(sum(1 for v in r5_vals if v > 0) / len(r5_vals) * 100.0, 1) if r5_vals else None
        avg_5d = _avg("ret_5d_pct")
        stop_5d = _rate("stop_hit_5d")
        return {
            "count": len(subset),
            "matured5d": len(r5_vals),
            "winRate5dPct": win_5d,
            "avgRet5d": avg_5d,
            "avgRet5dPct": avg_5d,
            "avgRet10d": _avg("ret_10d_pct"),
            "avgRet20d": _avg("ret_20d_pct"),
            "stopHitRate5d": stop_5d,
            "stopHitRatePct": stop_5d,
            "stopHitRate10d": _rate("stop_hit_10d"),
        }

    top2_green = [r for r in rows if r.get("bucket") == "top2_green"]
    rest_pass = [r for r in rows if r.get("bucket") == "rest_pass"]
    red_veto = [r for r in rows if r.get("bucket") == "red_veto"]
    non_top2 = [r for r in rows if r.get("bucket") != "top2_green"]

    rows_desc = sorted(
        rows,
        key=lambda r: (r.get("trade_date", ""), -int(r.get("versus_rank") or 99)),
        reverse=True,
    )
    return {
        "targetDays": 20,
        "loggedDays": len(days),
        "totalEntries": len(rows),
        "groups": {
            "top2_green": _agg(top2_green),
            "rest_pass": _agg(rest_pass),
            "red_veto": _agg(red_veto),
            "non_top2_all": _agg(non_top2),
        },
        "rows": rows_desc[:120],
    }


def merge_uzi_overlay(
    raw_overlay: dict,
    trade_date: str,
    sectors_obj: dict = None,
    reviews_obj: dict = None,
    portal_obj: dict = None,
    overlay_path: pathlib.Path = UZI_OVERLAY_JSON,
    shadow_csv_path: pathlib.Path = UZI_SHADOW_CSV,
) -> dict:
    """校验、清洗并将一次 Gemini Task 产出的 UZI 排雷缩圈结果合入 uzi_overlay.json 与影子账本。"""
    if not isinstance(raw_overlay, dict):
        raise ValueError("uziOverlay must be a JSON object")
    raw_text = json.dumps(raw_overlay, ensure_ascii=False)
    _assert_no_secrets(raw_text, "uziOverlay")

    sectors_obj = sectors_obj if sectors_obj is not None else (_read_json(SECTORS_JSON, {}) or {})
    reviews_obj = reviews_obj if reviews_obj is not None else (_read_json(REVIEWS_JSON, {}) or {})
    portal_obj = portal_obj if portal_obj is not None else (_read_json(PORTAL_JSON, {}) or {})

    selection = select_candidates(sectors_obj, reviews_obj, portal_obj)
    core_codes = {str(c.get("code") or "").strip() for c in (selection.get("candidates") or [])}
    excl_by_code = {str(e.get("code") or "").strip(): e for e in (selection.get("excluded") or [])}

    def _infer_pool_tier(it: dict) -> str:
        t = str(it.get("poolTier") or "").strip()
        if t in ("core_top5", "overflow_rr_pass", "low_rr_watch"):
            return t
        c = str(it.get("code") or "").strip()
        if c in core_codes:
            return "core_top5"
        ex = excl_by_code.get(c)
        if ex:
            rr = float(ex.get("spaceRR") or it.get("spaceRR") or 0)
            return "overflow_rr_pass" if rr >= 2.0 else "low_rr_watch"
        rr = float(it.get("spaceRR") or 0)
        return "overflow_rr_pass" if rr >= 2.0 else "low_rr_watch"

    pool_by_code = {str(x.get("code") or "").strip(): x for x in (sectors_obj.get("stockPool") or [])}
    raw_items = list(raw_overlay.get("items") or [])
    new_items = [
        _sanitize_item(it, pool_by_code, idx)
        for idx, it in enumerate(raw_items, start=1)
        if str((it or {}).get("code") or "").strip()
    ]
    batch_tag = str(raw_overlay.get("batchTag") or "").strip()
    for it in new_items:
        it["poolTier"] = _infer_pool_tier(it)
        if batch_tag and not it.get("batchTag"):
            it["batchTag"] = batch_tag

    existing = _read_json(overlay_path, {}) or {}
    merge_mode = str(raw_overlay.get("mergeMode") or ("upsert" if batch_tag else "replace")).strip().lower()
    prev_same_day = next((r for r in (existing.get("runs") or []) if str(r.get("tradeDate") or "") == trade_date), None)

    if merge_mode in ("upsert", "append", "merge") and prev_same_day:
        by_code = {}
        for old_it in (prev_same_day.get("items") or []):
            oc = str(old_it.get("code") or "").strip()
            if oc:
                old_copy = dict(old_it)
                old_copy["poolTier"] = _infer_pool_tier(old_copy)
                by_code[oc] = old_copy
        for it in new_items:
            prev_it = by_code.get(it["code"])
            if prev_it and not it.get("visualCritic") and prev_it.get("visualCritic"):
                it["visualCritic"] = prev_it["visualCritic"]
            by_code[it["code"]] = it
        items = list(by_code.values())
        grade_ord = {"A": 0, "B": 1, "C": 2, "TOXIC": 4}
        tier_ord = {"core_top5": 0, "overflow_rr_pass": 1, "low_rr_watch": 2}
        items.sort(
            key=lambda x: (
                {"green": 0, "yellow": 1, "red": 2}.get(x.get("vetoFlag"), 9),
                grade_ord.get(((x.get("visualCritic") or {}).get("chartGrade") or ""), 3),
                tier_ord.get(x.get("poolTier") or "", 3),
                -float(x.get("spaceRR") or 0),
                int(x.get("versusRank") or 999),
            )
        )
        for rank_i, it in enumerate(items, start=1):
            it["versusRank"] = rank_i
    else:
        items = new_items
        items.sort(key=lambda x: (x["versusRank"], {"green": 0, "yellow": 1, "red": 2}.get(x["vetoFlag"], 9)))

    counts = {
        "total": len(items),
        "green": sum(1 for x in items if x["vetoFlag"] == "green"),
        "yellow": sum(1 for x in items if x["vetoFlag"] == "yellow"),
        "red": sum(1 for x in items if x["vetoFlag"] == "red"),
        "coreTop5": sum(1 for x in items if x.get("poolTier") == "core_top5"),
        "overflowRrPass": sum(1 for x in items if x.get("poolTier") == "overflow_rr_pass"),
        "lowRrWatch": sum(1 for x in items if x.get("poolTier") == "low_rr_watch"),
    }

    top_picks = [str(c).strip().split(".")[0] for c in (raw_overlay.get("topPicks") or []) if str(c).strip()]
    if merge_mode in ("upsert", "append", "merge") or not top_picks:
        top_picks = [
            x["code"]
            for x in items
            if x["vetoFlag"] != "red" and ((x.get("visualCritic") or {}).get("chartGrade") != "TOXIC")
        ][:5]

    merged_summary = str(raw_overlay.get("versusSummary") or "").strip()
    if merge_mode in ("upsert", "append", "merge") and prev_same_day and prev_same_day.get("versusSummary"):
        prev_sum = str(prev_same_day.get("versusSummary") or "").strip()
        if merged_summary and merged_summary not in prev_sum:
            merged_summary = (prev_sum + " | " + merged_summary)[-600:]
        elif not merged_summary:
            merged_summary = prev_sum

    headline_default = f"{trade_date} 全池 {counts['total']} 只买点排雷+视觉二审：{counts['green']} 绿 / {counts['yellow']} 黄 / {counts['red']} 红"
    run_record = {
        "tradeDate": trade_date,
        "updatedAt": _now_bj_iso(),
        "runMode": "multi_session_full_pool" if counts["total"] > 5 else str(raw_overlay.get("runMode") or "lite_batch_4slice"),
        "skillVersion": str(raw_overlay.get("skillVersion") or "UZI-Skill v3.9.4 + VisualCritic"),
        "gateSnapshot": str(raw_overlay.get("gateSnapshot") or _extract_gate_context(reviews_obj, portal_obj)["regimeTag"]),
        "headline": headline_default if (merge_mode in ("upsert", "append", "merge") and counts["total"] > 5) else str(raw_overlay.get("headline") or headline_default),
        "versusSummary": merged_summary,
        "topPicks": top_picks,
        "counts": counts,
        "items": items,
    }

    old_runs = [r for r in (existing.get("runs") or []) if str(r.get("tradeDate") or "") != trade_date]
    runs = [run_record] + old_runs
    runs.sort(key=lambda r: str(r.get("tradeDate") or ""), reverse=True)
    runs = runs[:30]

    prompt_text = generate_gemini_prompt(selection, include_publish_contract=True)

    if items:
        _upsert_shadow_log(trade_date, items, csv_path=shadow_csv_path)
        refresh_shadow_outcomes(sectors_obj, csv_path=shadow_csv_path)

    by_code_merged = dict(existing.get("visualCriticByCode") or {})
    for it in items:
        if it.get("visualCritic"):
            by_code_merged[it["code"]] = {**it["visualCritic"], "tradeDate": trade_date}

    doc = {
        "version": "1.0",
        "updatedAt": _now_bj_iso(),
        "status": "ready" if runs else "awaiting_first_run",
        "latestRunDate": runs[0]["tradeDate"] if runs else "",
        "visualCriticByCode": by_code_merged,
        "disciplineGuard": {
            "role": "买前排雷 + 多选一缩圈（纯外挂，零侵入耿鬼纯趋势观测台）",
            "forbidden": [
                "严禁用于买后扛单或放宽趋势止损位 stopPrice",
                "严禁采用 UZI 66 位评委综合平均分筛选趋势突破票",
                "严禁依据 DCF 目标价或买入评级覆写大盘 4D 阀门与 Avalon 仓位上限",
            ],
            "slices": [
                "切片① 硬雷一票否决（杀猪盘 8 信号 + 15 日财报/解禁/减持/立案事件窗）",
                "切片② 资金与辨识度（龙虎榜席位 + F 组游资 + 板块辨识度排名）",
                "切片③ 趋势/催化共振（D 组趋势 + B/H/I 组催化卡位；A/E 价投仅加分不扣分）",
                "切片④ 多选一横向 PK（--versus 相对排位与淘汰理由）",
            ],
        },
        "pendingSelection": selection,
        "readyPrompt": prompt_text,
        "runs": runs,
    }

    out_text = json.dumps(doc, ensure_ascii=False, indent=2)
    _assert_no_secrets(out_text, str(overlay_path))
    overlay_path.parent.mkdir(parents=True, exist_ok=True)
    overlay_path.write_text(out_text, encoding="utf-8", newline="\n")
    return doc


def merge_visual_critic_patch(
    raw_patch: dict,
    trade_date: str,
    overlay_path: pathlib.Path = UZI_OVERLAY_JSON,
) -> dict:
    """增量将独立 visualCritic 评审结果附加到 uzi_overlay.json 对应日期的标的卡片中（零侵入其他字段）。"""
    if not isinstance(raw_patch, dict):
        raise ValueError("visualCritic payload must be a JSON object")
    _assert_no_secrets(json.dumps(raw_patch, ensure_ascii=False), "visualCritic")

    raw_items = raw_patch.get("items") or []
    vc_by_code = {}
    for entry in raw_items:
        if not isinstance(entry, dict):
            continue
        code = str(entry.get("code") or "").strip().split(".")[0]
        vc = _sanitize_visual_critic(entry.get("visualCritic") if isinstance(entry.get("visualCritic"), dict) else entry)
        if code and vc:
            vc_by_code[code] = vc

    doc = _read_json(overlay_path, {}) or {}
    runs = doc.get("runs") or []
    target_run = None
    for r in runs:
        if str(r.get("tradeDate") or "") == trade_date:
            target_run = r
            break
    if target_run is None and runs:
        target_run = runs[0]

    attached = 0
    if target_run is not None:
        for it in target_run.get("items") or []:
            c = str(it.get("code") or "").strip()
            if c in vc_by_code:
                it["visualCritic"] = vc_by_code[c]
                attached += 1
        target_run["visualCriticUpdatedAt"] = _now_bj_iso()
        if raw_patch.get("summary"):
            target_run["visualCriticSummary"] = str(raw_patch["summary"]).strip()[:240]

    by_code_top = doc.get("visualCriticByCode") or {}
    for c, vc in vc_by_code.items():
        by_code_top[c] = {**vc, "tradeDate": trade_date}
    doc["visualCriticByCode"] = by_code_top
    doc["updatedAt"] = _now_bj_iso()

    out_text = json.dumps(doc, ensure_ascii=False, indent=2)
    _assert_no_secrets(out_text, str(overlay_path))
    overlay_path.write_text(out_text, encoding="utf-8", newline="\n")
    return {"attached": attached, "totalSubmitted": len(vc_by_code), "tradeDate": trade_date}


def sync_pending_selection(
    sectors_obj: dict = None,
    reviews_obj: dict = None,
    portal_obj: dict = None,
    overlay_path: pathlib.Path = UZI_OVERLAY_JSON,
    shadow_csv_path: pathlib.Path = UZI_SHADOW_CSV,
) -> dict:
    """刷新当日待扫临界 B 点候选池与 Gemini Task 专用指令，不覆盖历史 runs。"""
    sectors_obj = sectors_obj if sectors_obj is not None else (_read_json(SECTORS_JSON, {}) or {})
    reviews_obj = reviews_obj if reviews_obj is not None else (_read_json(REVIEWS_JSON, {}) or {})
    portal_obj = portal_obj if portal_obj is not None else (_read_json(PORTAL_JSON, {}) or {})

    selection = select_candidates(sectors_obj, reviews_obj, portal_obj)
    prompt_text = generate_gemini_prompt(selection, include_publish_contract=True)
    existing = _read_json(overlay_path, {}) or {}
    runs = list(existing.get("runs") or [])

    if shadow_csv_path.exists():
        refresh_shadow_outcomes(sectors_obj, csv_path=shadow_csv_path)
    else:
        shadow_csv_path.parent.mkdir(parents=True, exist_ok=True)
        with shadow_csv_path.open("w", encoding="utf-8", newline="\n") as f:
            writer = csv.DictWriter(f, fieldnames=SHADOW_FIELDS)
            writer.writeheader()

    doc = {
        "version": "1.0",
        "updatedAt": _now_bj_iso(),
        "status": "ready" if runs else "awaiting_first_run",
        "latestRunDate": runs[0]["tradeDate"] if runs else "",
        "visualCriticByCode": dict(existing.get("visualCriticByCode") or {}),
        "disciplineGuard": {
            "role": "买前排雷 + 多选一缩圈（纯外挂，零侵入耿鬼纯趋势观测台）",
            "forbidden": [
                "严禁用于买后扛单或放宽趋势止损位 stopPrice",
                "严禁采用 UZI 66 位评委综合平均分筛选趋势突破票",
                "严禁依据 DCF 目标价或买入评级覆写大盘 4D 阀门与 Avalon 仓位上限",
            ],
            "slices": [
                "切片① 硬雷一票否决（杀猪盘 8 信号 + 15 日财报/解禁/减持/立案事件窗）",
                "切片② 资金与辨识度（龙虎榜席位 + F 组游资 + 板块辨识度排名）",
                "切片③ 趋势/催化共振（D 组趋势 + B/H/I 组催化卡位；A/E 价投仅加分不扣分）",
                "切片④ 多选一横向 PK（--versus 相对排位与淘汰理由）",
            ],
        },
        "pendingSelection": selection,
        "readyPrompt": prompt_text,
        "runs": runs,
    }
    out_text = json.dumps(doc, ensure_ascii=False, indent=2)
    _assert_no_secrets(out_text, str(overlay_path))
    overlay_path.parent.mkdir(parents=True, exist_ok=True)
    overlay_path.write_text(out_text, encoding="utf-8", newline="\n")
    return doc


def build_uzi_portal_meta(overlay_doc: dict = None, shadow_summary: dict = None) -> dict:
    """为 index.html (烛台簿) 生成极轻量 UZI 跳转徽章摘要。"""
    overlay_doc = overlay_doc if overlay_doc is not None else (_read_json(UZI_OVERLAY_JSON, {}) or {})
    shadow_summary = shadow_summary if shadow_summary is not None else load_shadow_summary()
    runs = overlay_doc.get("runs") or []
    pending = overlay_doc.get("pendingSelection") or {}
    pending_cands = pending.get("candidates") or []
    latest_run = runs[0] if runs else None
    latest_date = latest_run["tradeDate"] if latest_run else ""
    pending_date = str(pending.get("tradeDate") or "")
    is_current = bool(latest_run and latest_date == pending_date)

    top_pick_label = ""
    if latest_run and latest_run.get("items"):
        greens = [x for x in latest_run["items"] if x.get("vetoFlag") != "red"]
        if greens:
            top_pick_label = f"{greens[0]['code']} {greens[0]['name']}"

    return {
        "status": "ready" if latest_run else "awaiting_first_run",
        "isCurrent": is_current,
        "latestRunDate": latest_date,
        "pendingDate": pending_date,
        "pendingCount": len(pending_cands),
        "counts": (latest_run or {}).get("counts") or {"total": 0, "green": 0, "yellow": 0, "red": 0},
        "headline": (latest_run or {}).get("headline") or "",
        "topPick": top_pick_label,
        "shadowDays": int(shadow_summary.get("loggedDays") or 0),
        "shadowTarget": int(shadow_summary.get("targetDays") or 20),
    }


def select_shard(
    shard_name: str,
    sectors_obj: dict = None,
    reviews_obj: dict = None,
    portal_obj: dict = None,
    overlay_path: pathlib.Path = UZI_OVERLAY_JSON,
    skip_done: bool = False,
    min_rr: float = 2.0,
) -> dict:
    """按确定性全池分片规则切出 core / ext1 / ext2 / lowrr 标的（供全自动多定时任务无重复扩扫）。"""
    shard = str(shard_name or "core").strip().lower()
    if shard not in ("core", "ext1", "ext2", "lowrr"):
        raise ValueError(f"Unsupported shard: {shard_name!r} (must be core|ext1|ext2|lowrr)")

    sectors_obj = sectors_obj if sectors_obj is not None else (_read_json(SECTORS_JSON, {}) or {})
    reviews_obj = reviews_obj if reviews_obj is not None else (_read_json(REVIEWS_JSON, {}) or {})
    portal_obj = portal_obj if portal_obj is not None else (_read_json(PORTAL_JSON, {}) or {})

    sel = select_candidates(sectors_obj, reviews_obj, portal_obj, max_candidates=5, min_rr=min_rr)
    trade_date = str(sel.get("tradeDate") or "")
    skip_gate = bool(sel.get("skipRecommended"))
    core_list = list(sel.get("candidates") or [])
    excl_list = list(sel.get("excluded") or [])
    overflow_list = [e for e in excl_list if float(e.get("spaceRR") or 0) >= min_rr]
    lowrr_list = [e for e in excl_list if float(e.get("spaceRR") or 0) < min_rr]

    shard_meta = {
        "core": ("core_top5", "uzi_core", core_list),
        "ext1": ("overflow_rr_pass", "uzi_ext1", overflow_list[:8]),
        "ext2": ("overflow_rr_pass", "uzi_ext2", overflow_list[8:16]),
        "lowrr": ("low_rr_watch", "uzi_lowrr", lowrr_list[:10]),
    }
    pool_tier, doc_suffix, raw_targets = shard_meta[shard]

    already_done = set()
    if skip_done and trade_date:
        ov = _read_json(overlay_path, {}) or {}
        same_day = next((r for r in (ov.get("runs") or []) if str(r.get("tradeDate") or "") == trade_date), None)
        if same_day:
            already_done = {str(x.get("code") or "").strip() for x in (same_day.get("items") or []) if x.get("code")}

    targets = [x for x in raw_targets if str(x.get("code") or "").strip() not in already_done]
    codes = [str(x.get("code") or "").strip() for x in targets if str(x.get("code") or "").strip()]

    should_skip = skip_gate or len(codes) == 0
    if skip_gate:
        skip_reason = "大盘4D/2.0阀门处于空仓禁买区间，自动跳过本分片"
    elif len(raw_targets) == 0:
        skip_reason = f"今日分片 {shard} 无候选标的（空片短路）"
    elif len(codes) == 0:
        skip_reason = f"今日分片 {shard} 全部 {len(raw_targets)} 只标的已完成扫描（幂等短路）"
    else:
        skip_reason = ""

    return {
        "tradeDate": trade_date,
        "shard": shard,
        "poolTier": pool_tier,
        "batchTag": f"auto_{shard}",
        "docTitle": f"GengguiObservatoryReview_{trade_date}_{doc_suffix}" if trade_date else "",
        "skipRecommended": skip_gate,
        "shouldSkip": should_skip,
        "skipReason": skip_reason,
        "rawShardCount": len(raw_targets),
        "alreadyDoneSkipped": len(raw_targets) - len(targets),
        "count": len(targets),
        "codesCsv": ",".join(codes),
        "gate": sel.get("gate") or {},
        "targets": [
            {
                **t,
                "cardUrl": f"{PAGES_BASE_URL}/observatory/visual_cards/card_{str(t.get('code') or '').strip()}.png",
            }
            for t in targets
        ],
    }


def export_all_shards(
    sectors_obj: dict = None,
    reviews_obj: dict = None,
    portal_obj: dict = None,
    overlay_path: pathlib.Path = UZI_OVERLAY_JSON,
    shards_path: pathlib.Path = UZI_SHARDS_JSON,
    min_rr: float = 2.0,
) -> dict:
    """预计算 core / ext1 / ext2 / lowrr 全部分片清单并落盘 observatory/data/uzi_shards.json。

    让 Gemini 定时任务直接通过公开静态 HTTPS `curl` 读取分片与预渲染 K 线卡片，
    全程零 `git clone`、零下载脚本执行，彻底避免触发安全确认弹窗。
    """
    sectors_obj = sectors_obj if sectors_obj is not None else (_read_json(SECTORS_JSON, {}) or {})
    reviews_obj = reviews_obj if reviews_obj is not None else (_read_json(REVIEWS_JSON, {}) or {})
    portal_obj = portal_obj if portal_obj is not None else (_read_json(PORTAL_JSON, {}) or {})

    shards: dict = {}
    all_codes: list = []
    seen_codes: set = set()
    trade_date = ""
    gate_obj = {}

    for shard_name in ("core", "ext1", "ext2", "lowrr"):
        raw_sh = select_shard(
            shard_name,
            sectors_obj,
            reviews_obj,
            portal_obj,
            overlay_path=overlay_path,
            skip_done=False,
            min_rr=min_rr,
        )
        for t in raw_sh.get("targets") or []:
            c = str(t.get("code") or "").strip()
            if c and c not in seen_codes:
                seen_codes.add(c)
                all_codes.append(c)

        sh = select_shard(
            shard_name,
            sectors_obj,
            reviews_obj,
            portal_obj,
            overlay_path=overlay_path,
            skip_done=True,
            min_rr=min_rr,
        )
        shards[shard_name] = sh
        if not trade_date and sh.get("tradeDate"):
            trade_date = str(sh["tradeDate"])
        if not gate_obj and sh.get("gate"):
            gate_obj = sh["gate"]

    doc = {
        "version": "1.0",
        "generatedAt": _now_bj_iso(),
        "tradeDate": trade_date,
        "pagesBaseUrl": PAGES_BASE_URL,
        "rubricUrl": f"{PAGES_BASE_URL}/observatory/visual_cards/visual_critic_rubric.md",
        "manifestUrl": f"{PAGES_BASE_URL}/observatory/visual_cards/manifest.json",
        "gate": gate_obj,
        "allCodes": all_codes,
        "shards": shards,
    }
    out_text = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    _assert_no_secrets(out_text, str(shards_path))
    shards_path.parent.mkdir(parents=True, exist_ok=True)
    shards_path.write_text(out_text, encoding="utf-8", newline="\n")
    return doc


def main():
    ap = argparse.ArgumentParser(description="临界 B 点 · UZI-Skill 外挂排雷与缩圈调度器")
    ap.add_argument("--select", action="store_true", help="输出当前 sectors_bundle.json 前置硬滤后的临界 B 点候选 JSON")
    ap.add_argument("--select-shard", choices=["core", "ext1", "ext2", "lowrr"], help="输出确定性全池分片候选（core|ext1|ext2|lowrr）")
    ap.add_argument("--export-shards", action="store_true", help="预计算并写入 observatory/data/uzi_shards.json（含全部 4 分片与卡片 URL）")
    ap.add_argument("--skip-done", action="store_true", help="与 --select-shard 搭配使用：自动跳过当日 uzi_overlay.json 已扫标的")
    ap.add_argument("--prompt", action="store_true", help="生成可直接贴入 Gemini Task (Carbon) 的 UZI 排雷缩圈指令")
    ap.add_argument("--save-prompt", metavar="PATH", help="将生成的 Gemini Task 指令写入指定文件")
    ap.add_argument("--max-candidates", type=int, default=5, help="单批最多送入 UZI 的候选数量（默认 5）")
    ap.add_argument("--min-rr", type=float, default=2.0, help="前置硬滤最低空间盈亏比（默认 2.0）")
    ap.add_argument("--init", action="store_true", help="刷新 uzi_overlay.json 的当日候选池与影子账本表头")
    ap.add_argument("--apply", metavar="JSON_PATH", help="合入 Gemini Task 返回的 UZI 排雷缩圈 JSON（支持顶层或 uziOverlay 包装）")
    ap.add_argument("--update-shadow", action="store_true", help="利用最新日K回填影子账本 5D/10D/20D 后验收益与止损触发")
    ap.add_argument("--build", action="store_true", help="合入/初始化后顺带执行 daily_update.py --build 重新编译页面")
    args = ap.parse_args()

    sectors_obj = _read_json(SECTORS_JSON, {}) or {}
    reviews_obj = _read_json(REVIEWS_JSON, {}) or {}
    portal_obj = _read_json(PORTAL_JSON, {}) or {}

    acted = False

    if args.select:
        sel = select_candidates(sectors_obj, reviews_obj, portal_obj, args.max_candidates, args.min_rr)
        print(json.dumps(sel, ensure_ascii=False, indent=2))
        acted = True

    if args.select_shard:
        sh = select_shard(args.select_shard, sectors_obj, reviews_obj, portal_obj, skip_done=args.skip_done, min_rr=args.min_rr)
        print(json.dumps(sh, ensure_ascii=False, indent=2))
        acted = True

    if args.export_shards:
        sh_doc = export_all_shards(sectors_obj, reviews_obj, portal_obj, min_rr=args.min_rr)
        print(
            f"[uzi] Exported all shards for {sh_doc.get('tradeDate')} "
            f"(allCodes={len(sh_doc.get('allCodes') or [])}) -> {UZI_SHARDS_JSON}"
        )
        acted = True

    if args.prompt or args.save_prompt:
        sel = select_candidates(sectors_obj, reviews_obj, portal_obj, args.max_candidates, args.min_rr)
        txt = generate_gemini_prompt(sel, include_publish_contract=True)
        if args.save_prompt:
            p = pathlib.Path(args.save_prompt)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(txt, encoding="utf-8", newline="\n")
            print(f"[uzi] Saved Gemini Task prompt -> {p} ({len(sel['candidates'])} candidates)")
        else:
            print(txt)
        acted = True

    if args.init:
        doc = sync_pending_selection(sectors_obj, reviews_obj, portal_obj)
        sh_doc = export_all_shards(sectors_obj, reviews_obj, portal_obj, min_rr=args.min_rr)
        print(
            f"[uzi] Synced pending selection for {doc['pendingSelection'].get('tradeDate')} "
            f"({len(doc['pendingSelection'].get('candidates') or [])} candidates, allCodes={len(sh_doc.get('allCodes') or [])}) -> {UZI_OVERLAY_JSON} & {UZI_SHARDS_JSON}"
        )
        acted = True

    if args.apply:
        p = pathlib.Path(args.apply)
        raw_text = p.read_text(encoding="utf-8-sig")
        _assert_no_secrets(raw_text, str(p))
        payload = json.loads(raw_text)
        if "uziOverlay" in payload and isinstance(payload["uziOverlay"], dict):
            overlay = payload["uziOverlay"]
            tdate = str(payload.get("date") or overlay.get("tradeDate") or "").strip()
        else:
            overlay = payload
            tdate = str(overlay.get("tradeDate") or overlay.get("date") or "").strip()
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", tdate):
            raise ValueError(f"Invalid trade date in UZI payload: {tdate!r}")
        doc = merge_uzi_overlay(overlay, tdate, sectors_obj, reviews_obj, portal_obj)
        export_all_shards(sectors_obj, reviews_obj, portal_obj, min_rr=args.min_rr)
        latest = doc["runs"][0]
        print(
            f"[uzi] Merged {tdate} ({latest['counts']['total']} stocks: "
            f"G={latest['counts']['green']} Y={latest['counts']['yellow']} R={latest['counts']['red']}) -> {UZI_OVERLAY_JSON}"
        )
        acted = True

    if args.update_shadow:
        res = refresh_shadow_outcomes(sectors_obj)
        print(f"[uzi] Refreshed shadow log: {res['rows']} rows, {res['updated']} updated -> {UZI_SHADOW_CSV}")
        acted = True

    if args.build:
        sys.path.insert(0, str(SCRIPT_DIR))
        import daily_update
        daily_update.build_pages()
        acted = True

    if not acted:
        ap.print_help()


if __name__ == "__main__":
    main()
