#!/usr/bin/env python3
"""
每周赛场 + UZI 影子账本反事实审计引擎 (Weekly Audit Engine · A1.1)
====================================================================
铁律：
  1. 全部数值统计（UZI 反事实 5D/10D/20D Alpha、Arena 11 路选手绩效、
     财务恒等式对账、市场九宫格分桶胜率）100% 由本 Python 脚本确定性计算，
     严禁由大模型口算。
  2. 样本不足时如实标明 sampleStatus="accumulating"，绝不编造 Alpha。
  3. 仅处理公开观测数据（arena_bundle / arena_state / uzi_shadow_log / reviews_bundle），
     严禁触碰任何私有持仓或密钥。
"""

import argparse
import datetime as dt
import json
import math
import pathlib
import re
import sys
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
DATA_DIR = SCRIPT_DIR.parent / "data"
ARENA_BUNDLE_JSON = DATA_DIR / "arena_bundle.json"
ARENA_STATE_JSON = DATA_DIR / "arena_state.json"
REVIEWS_JSON = DATA_DIR / "reviews_bundle.json"
SECTORS_JSON = DATA_DIR / "sectors_bundle.json"
WEEKLY_AUDIT_JSON = DATA_DIR / "weekly_audit.json"

SECRET_RE = re.compile(
    r"(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}"
    r"|AIza[0-9A-Za-z\-_]{30,}|CandleLedger_PrivateWatch|private_watch_positions)",
    re.IGNORECASE,
)


def _now_bj_iso() -> str:
    return dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")


def _today_bj() -> str:
    return dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).strftime("%Y-%m-%d")


def _read_json(path: pathlib.Path, default: Any = None) -> Any:
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _assert_clean(text: str, label: str) -> None:
    if SECRET_RE.search(text or ""):
        raise RuntimeError(f"Secret or private marker detected in {label}; aborted!")


def _round(v: Any, ndigits: int = 2) -> Optional[float]:
    if v is None:
        return None
    try:
        f = float(v)
        if not math.isfinite(f):
            return None
        return round(f, ndigits)
    except (TypeError, ValueError):
        return None


def _load_uzi_selector():
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import uzi_selector
    return uzi_selector


def classify_uzi_sample_status(
    matured_5d_total: int, g_top2: dict, g_red: dict, g_non_top2: dict
) -> Tuple[str, str]:
    """Require >=3 matured samples per compared group; surface negative drag vs non_top2 if red_veto is unmatured."""
    def _diff(a, b):
        if a is None or b is None:
            return None
        return round(float(a) - float(b), 2)

    m_top2 = int(g_top2.get("matured5d") or 0)
    m_red = int(g_red.get("matured5d") or 0)
    m_non_top2 = int(g_non_top2.get("matured5d") or 0)
    alpha_vs_red = _diff(g_top2.get("avgRet5d"), g_red.get("avgRet5d"))
    alpha_vs_nontop2 = _diff(g_top2.get("avgRet5d"), g_non_top2.get("avgRet5d"))

    if matured_5d_total < 5:
        return "accumulating", f"样本沉淀期（满5日 {matured_5d_total} / 最低5条）"
    if m_top2 >= 3 and m_red >= 3 and alpha_vs_red is not None:
        if alpha_vs_red > 0:
            return "positive_alpha", f"初现正超额（Top2 跑赢否决组 +{alpha_vs_red:.2f}%）"
        if alpha_vs_red < -1.0:
            return "negative_drag", f"疑似负拖累（Top2 落后否决组 {alpha_vs_red:.2f}%，需复核排雷口径）"
        return "neutral", "暂呈中性（Top2 与否决组差异未拉开）"
    if m_top2 >= 3 and m_non_top2 >= 3 and alpha_vs_nontop2 is not None and alpha_vs_nontop2 < -1.0:
        return (
            "negative_drag_nontop2",
            f"预警：否决组样本未成熟（{m_red}/3），但 Top2 暂跑输其余组 {alpha_vs_nontop2:.2f}%",
        )
    return "accumulating", f"分组样本待成熟（Top2={m_top2}/3, 否决组={m_red}/3）"


def reconcile_account_from_holdings(
    market: str, acct_raw: dict, reported_eq: Optional[float]
) -> Tuple[bool, float, List[str]]:
    """Independently recompute equity from raw arena_state holdings (never trust bundle mv = eq - cash)."""
    errors: List[str] = []
    cash = _round(acct_raw.get("cash"), 2)
    if reported_eq is None or cash is None:
        return False, 0.0, [f"[{market}] 报告净值或现金为空"]
    holdings = acct_raw.get("holdings") or {}
    recalc_mv = 0.0
    if market == "cn":
        for sym, h in holdings.items():
            if not isinstance(h, dict):
                continue
            shares = float(h.get("shares") or 0.0)
            px = float(h.get("price") or 0.0)
            if shares < 0 or px < 0:
                errors.append(f"[cn] 异常持仓 {sym}: shares={shares}, price={px}")
            recalc_mv += shares * px
    else:
        for sym, h in holdings.items():
            if not isinstance(h, dict):
                continue
            margin = float(h.get("marginLocked") or 0.0)
            shares = float(h.get("shares") or 0.0)
            mult = float(h.get("mult") or 1.0)
            raw_cost = h.get("cost") if h.get("cost") is not None else h.get("costPrice")
            cost = float(raw_cost or 0.0)
            px = float(h.get("price") or cost)
            sign = 1.0 if str(h.get("direction") or "long").lower() == "long" else -1.0
            floating = sign * (px - cost) * shares * mult
            recalc_mv += margin + floating
    recalc_eq = round(cash + recalc_mv, 2)
    diff_val = round(abs(float(reported_eq) - recalc_eq), 2)
    if diff_val > 1.0:
        errors.append(f"[{market}] 持仓明细勾稽偏差 {diff_val:.2f} 元 (reported={reported_eq}, recalc={recalc_eq})")
    if cash < -1.0:
        errors.append(f"[{market}] 出现异常负现金 {cash:.2f}")
    return len(errors) == 0, diff_val, errors


def _compute_uzi_counterfactual(sectors_obj: dict) -> dict:
    us = _load_uzi_selector()
    refresh_res = us.refresh_shadow_outcomes(sectors_obj)
    shadow = us.load_shadow_summary()
    groups = shadow.get("groups") or {}
    rows = shadow.get("rows") or []

    matured_5d = [r for r in rows if (r.get("ret_5d_pct") or "").strip() != ""]
    matured_10d = [r for r in rows if (r.get("ret_10d_pct") or "").strip() != ""]
    matured_20d = [r for r in rows if (r.get("ret_20d_pct") or "").strip() != ""]

    g_top2 = groups.get("top2_green") or {}
    g_rest = groups.get("rest_pass") or {}
    g_red = groups.get("red_veto") or {}
    g_non_top2 = groups.get("non_top2_all") or {}

    def _diff(a, b):
        if a is None or b is None:
            return None
        return round(float(a) - float(b), 2)

    alpha_5d_vs_red = _diff(g_top2.get("avgRet5d"), g_red.get("avgRet5d"))
    alpha_5d_vs_nontop2 = _diff(g_top2.get("avgRet5d"), g_non_top2.get("avgRet5d"))
    alpha_10d_vs_red = _diff(g_top2.get("avgRet10d"), g_red.get("avgRet10d"))
    stop_avoid_5d = _diff(g_red.get("stopHitRate5d"), g_top2.get("stopHitRate5d"))

    status, status_label = classify_uzi_sample_status(len(matured_5d), g_top2, g_red, g_non_top2)

    return {
        "targetDays": int(shadow.get("targetDays") or 20),
        "loggedDays": int(shadow.get("loggedDays") or 0),
        "totalEntries": int(shadow.get("totalEntries") or 0),
        "refreshedNow": int(refresh_res.get("updated") or 0),
        "maturedCounts": {
            "d5": len(matured_5d),
            "d10": len(matured_10d),
            "d20": len(matured_20d),
        },
        "sampleStatus": status,
        "sampleStatusLabel": status_label,
        "groups": {
            "top2_green": g_top2,
            "rest_pass": g_rest,
            "red_veto": g_red,
            "non_top2_all": g_non_top2,
        },
        "counterfactual": {
            "top2MinusRed5dPct": alpha_5d_vs_red,
            "top2MinusNonTop25dPct": alpha_5d_vs_nontop2,
            "top2MinusRed10dPct": alpha_10d_vs_red,
            "redMinusTop2StopHit5dPct": stop_avoid_5d,
        },
    }


def _extract_closed_trade_records(trades: List[Dict[str, Any]]) -> List[Tuple[str, float]]:
    """Extract (entry_source, realized_pnl) pairs supporting both legacy EXIT rows and real arena_engine trades."""
    records: List[Tuple[str, float]] = []
    open_pos: Dict[str, Dict[str, Any]] = {}
    fut_mults: Dict[str, float] = {}
    try:
        if str(SCRIPT_DIR) not in sys.path:
            sys.path.insert(0, str(SCRIPT_DIR))
        import arena_engine as ae
        fut_mults = {k: float(v.get("mult") or 1.0) for k, v in (ae.FUTURES_SPECS or {}).items()}
    except Exception:
        fut_mults = {}

    for t in trades:
        if not isinstance(t, dict):
            continue
        if t.get("side") == "EXIT" and t.get("pnl") is not None:
            src = "AI" if str(t.get("source") or "").upper() == "AI" else "规则"
            records.append((src, float(t["pnl"])))
            continue

        action = str(t.get("action") or "").upper()
        code = str(t.get("code") or "").strip()
        if action in ("BUY", "SHORT") and code:
            open_pos[code] = t
            continue
        if action in ("SELL", "COVER"):
            entry = open_pos.pop(code, None)
            raw_src = t.get("entrySource") or (entry.get("source") if entry else None) or t.get("source")
            src = "AI" if str(raw_src or "").upper() == "AI" else "规则"
            if t.get("pnlCash") is not None:
                pnl_val = float(t["pnlCash"])
            elif t.get("pnl") is not None:
                pnl_val = float(t["pnl"])
            elif entry is not None and t.get("price") is not None and entry.get("price") is not None:
                entry_px = float(entry["price"])
                exit_px = float(t["price"])
                shares = float(t.get("shares") if t.get("shares") is not None else (entry.get("shares") or 0.0))
                mult = float(fut_mults.get(code, 1.0)) if action == "COVER" or code in fut_mults else 1.0
                sign = 1.0 if action == "SELL" else -1.0
                exit_fee = float(t.get("fee") or 0.0)
                entry_fee = float(entry.get("fee") or 0.0)
                pnl_val = round(sign * (exit_px - entry_px) * shares * mult - exit_fee - entry_fee, 2)
            elif t.get("pnlPct") is not None:
                pnl_val = float(t["pnlPct"])
            else:
                continue
            records.append((src, pnl_val))
    return records


def compute_source_attribution(trades: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """Separate realized performance attribution between deterministic rules and AI overrides."""
    buckets: Dict[str, List[float]] = {"规则": [], "AI": []}
    for src, pnl_val in _extract_closed_trade_records(trades):
        buckets[src].append(pnl_val)
    out: Dict[str, Dict[str, Any]] = {}
    for src, pnls in buckets.items():
        wins = sum(1 for x in pnls if x > 0)
        out[src] = {
            "count": len(pnls),
            "winRatePct": round(wins / len(pnls) * 100.0, 1) if pnls else None,
            "totalPnl": round(sum(pnls), 2),
        }
    return out


def _audit_arena_and_regime(arena_bundle: dict, arena_state: dict, reviews_obj: dict, sectors_obj: dict) -> dict:
    # 1. 构建历史日期 -> 大盘九宫格映射（由 subagentOpinions.sys2.cellNo 与当前 sectors broadGate 补齐）
    date_to_cell: Dict[str, int] = {}
    for d, op in (reviews_obj.get("subagentOpinions") or {}).items():
        if not isinstance(op, dict):
            continue
        sys2 = (op.get("a") or {}).get("sys2") or op.get("sys2") or {}
        cno = sys2.get("cellNo")
        if isinstance(cno, int) and 1 <= cno <= 9:
            date_to_cell[str(d)] = cno

    broad_cell = ((sectors_obj.get("broadGate") or {}).get("cellNo"))
    sec_date = str(sectors_obj.get("tradeDate") or "")
    if isinstance(broad_cell, int) and 1 <= broad_cell <= 9 and sec_date:
        date_to_cell.setdefault(sec_date, broad_cell)

    accounting_checks = []
    anomalies = []
    market_summaries = {}
    regime_matrix: Dict[str, Dict[str, Any]] = {}

    markets_b = arena_bundle.get("markets") or {}
    markets_s = arena_state.get("markets") or {}

    for mk in ("cn", "futures"):
        mb = markets_b.get(mk) or {}
        ms = markets_s.get(mk) or {}
        players = mb.get("players") or []
        accounts = ms.get("accounts") or {}

        rows = []
        for p in players:
            pid = str(p.get("id") or "")
            eq = _round(p.get("equity"), 2)
            cash = _round(p.get("cash"), 2)
            mv = _round(p.get("marketValue"), 2)
            ret_pct = _round(p.get("totalReturnPct"), 2)
            dd_pct = _round(p.get("maxDrawdownPct"), 2)
            win_pct = _round(p.get("winRatePct"), 1)
            closed_n = int(p.get("closedTrades") or 0)
            exp_pct = _round(p.get("exposurePct"), 1)
            stats = p.get("stats") or {}

            acct_raw = accounts.get(pid) or {}

            # 财务恒等式校验（独立基于 arena_state.holdings 复式重算，覆盖 A 股与期货全部账户）
            acct_ok, diff_val, rec_errs = reconcile_account_from_holdings(mk, acct_raw, eq)
            if not acct_ok:
                anomalies.extend([f"[{mk}/{pid}] {e}" for e in rec_errs])

            accounting_checks.append({
                "market": mk,
                "playerId": pid,
                "name": p.get("name") or pid,
                "ok": acct_ok,
                "equity": eq,
                "cash": cash,
                "marketValue": mv,
                "identityDiff": diff_val,
            })

            # 九宫格分桶（基于 equityCurve 逐日变化）
            curve = p.get("equityCurve") or []
            for idx in range(1, len(curve)):
                prev_e = float(curve[idx - 1].get("equity") or 0)
                cur_e = float(curve[idx].get("equity") or 0)
                cdate = str(curve[idx].get("date") or "")
                cell = date_to_cell.get(cdate)
                if prev_e > 0 and cell:
                    day_ret = (cur_e / prev_e - 1.0) * 100.0
                    key = f"#{cell}"
                    cell_bucket = regime_matrix.setdefault(key, {"cellNo": cell, "days": 0, "players": {}})
                    pb = cell_bucket["players"].setdefault(pid, {"name": p.get("name") or pid, "days": 0, "cumRetPct": 0.0, "winDays": 0})
                    pb["days"] += 1
                    pb["cumRetPct"] = round(pb["cumRetPct"] + day_ret, 3)
                    if day_ret > 0:
                        pb["winDays"] += 1

            # 已平仓明细统计
            trades = acct_raw.get("trades") or []
            realized_pnls = [pnl for _, pnl in _extract_closed_trade_records(trades)]
            avg_win = _round(sum(x for x in realized_pnls if x > 0) / max(1, sum(1 for x in realized_pnls if x > 0)), 2) if any(x > 0 for x in realized_pnls) else None
            avg_loss = _round(abs(sum(x for x in realized_pnls if x < 0)) / max(1, sum(1 for x in realized_pnls if x < 0)), 2) if any(x < 0 for x in realized_pnls) else None
            payoff = _round(avg_win / avg_loss, 2) if (avg_win and avg_loss and avg_loss > 0) else None

            rows.append({
                "id": pid,
                "name": p.get("name") or pid,
                "equity": eq,
                "totalReturnPct": ret_pct,
                "maxDrawdownPct": dd_pct,
                "closedTrades": closed_n,
                "winRatePct": win_pct,
                "payoffRatio": payoff,
                "exposurePct": exp_pct,
                "positionCount": int(p.get("positionCount") or 0),
                "pendingCount": len(p.get("pendingOrders") or []),
                "falseBreakoutFills": int(stats.get("falseBreakoutFills") or 0),
                "t1TrappedCount": int(stats.get("t1TrappedCount") or 0),
                "totalFees": _round(stats.get("totalFees"), 2),
                "sourceAttribution": compute_source_attribution(trades),
            })

        rows.sort(key=lambda r: (r["totalReturnPct"] if r["totalReturnPct"] is not None else -999.0), reverse=True)
        market_summaries[mk] = {
            "label": mb.get("label") or mk,
            "tradeDate": mb.get("tradeDate") or "",
            "lastSettledSession": ms.get("lastSettledSession") or "",
            "nextTargetSession": ms.get("nextTargetSession") or "",
            "playerCount": len(rows),
            "totalClosedTrades": sum(r["closedTrades"] for r in rows),
            "leader": rows[0] if rows else None,
            "laggard": rows[-1] if rows else None,
            "leaderboard": rows,
        }

    # 更新每个九宫格桶的覆盖天数
    for cell_key, cb in regime_matrix.items():
        day_counts = [v["days"] for v in cb["players"].values()]
        cb["days"] = max(day_counts) if day_counts else 0

    return {
        "seasonId": arena_bundle.get("seasonId") or arena_state.get("seasonId") or "",
        "seasonStartDate": arena_bundle.get("seasonStartDate") or arena_state.get("seasonStartDate") or "",
        "initialCapital": arena_bundle.get("initialCapital") or 200000,
        "rejectedAiOrderCount": len(arena_state.get("rejectedAiOrders") or []),
        "accounting": {
            "allPassed": len(anomalies) == 0,
            "checkedAccounts": len(accounting_checks),
            "anomalyCount": len(anomalies),
            "anomalies": anomalies,
            "checks": accounting_checks,
        },
        "markets": market_summaries,
        "regimeMatrix": regime_matrix,
    }


def compute_deterministic_stats() -> dict:
    sectors_obj = _read_json(SECTORS_JSON, {}) or {}
    reviews_obj = _read_json(REVIEWS_JSON, {}) or {}
    arena_bundle = _read_json(ARENA_BUNDLE_JSON, {}) or {}
    arena_state = _read_json(ARENA_STATE_JSON, {}) or {}

    uzi_cf = _compute_uzi_counterfactual(sectors_obj)
    arena_audit = _audit_arena_and_regime(arena_bundle, arena_state, reviews_obj, sectors_obj)

    as_of = str(
        sectors_obj.get("tradeDate")
        or (arena_bundle.get("tradeDate") or "")
        or _today_bj()
    )
    return {
        "asOfDate": as_of,
        "computedAt": _now_bj_iso(),
        "uziCounterfactual": uzi_cf,
        "arenaAudit": arena_audit,
    }


def load_or_build_audit_doc(preserve_llm: bool = True) -> dict:
    prev = _read_json(WEEKLY_AUDIT_JSON, {}) or {}
    stats = compute_deterministic_stats()
    doc = {
        "version": "1.0",
        "updatedAt": _now_bj_iso(),
        "asOfDate": stats["asOfDate"],
        "stats": stats,
        "latestReport": prev.get("latestReport") if preserve_llm else None,
        "history": prev.get("history") if preserve_llm and isinstance(prev.get("history"), list) else [],
    }
    return doc


def merge_weekly_audit_payload(raw_audit: dict, trade_date: str) -> dict:
    """合入 Gemini Task 生成的周度反事实归因报告与代码/策略迭代提案（不覆盖 Python 确定性硬账）。"""
    if not isinstance(raw_audit, dict):
        raise ValueError("weeklyAudit payload must be a JSON object")
    _assert_clean(json.dumps(raw_audit, ensure_ascii=False), "weeklyAudit")

    doc = load_or_build_audit_doc(preserve_llm=True)
    report = {
        "date": trade_date,
        "weekLabel": str(raw_audit.get("weekLabel") or f"{trade_date} 周度审计"),
        "headline": str(raw_audit.get("headline") or "").strip(),
        "executiveSummary": str(raw_audit.get("executiveSummary") or "").strip(),
        "uziVerdict": str(raw_audit.get("uziVerdict") or "").strip(),
        "arenaFindings": [str(x).strip() for x in (raw_audit.get("arenaFindings") or []) if str(x).strip()][:8],
        "regimeInsights": [str(x).strip() for x in (raw_audit.get("regimeInsights") or []) if str(x).strip()][:6],
        "iterationProposals": [
            {
                "title": str((p or {}).get("title") or "").strip(),
                "target": str((p or {}).get("target") or "").strip(),
                "evidence": str((p or {}).get("evidence") or "").strip(),
                "action": str((p or {}).get("action") or "").strip(),
                "priority": str((p or {}).get("priority") or "P2").strip(),
            }
            for p in (raw_audit.get("iterationProposals") or [])
            if isinstance(p, dict) and str(p.get("title") or "").strip()
        ][:6],
        "accountingNote": str(raw_audit.get("accountingNote") or "").strip(),
        "generatedAt": _now_bj_iso(),
    }

    doc["latestReport"] = report
    hist = [h for h in (doc.get("history") or []) if h.get("date") != trade_date]
    doc["history"] = [report] + hist[:25]
    doc["updatedAt"] = _now_bj_iso()

    out_text = json.dumps(doc, ensure_ascii=False, indent=2)
    _assert_clean(out_text, str(WEEKLY_AUDIT_JSON))
    WEEKLY_AUDIT_JSON.write_text(out_text + "\n", encoding="utf-8", newline="\n")
    return doc


def build_weekly_audit_portal_meta(audit_doc: dict = None) -> dict:
    doc = audit_doc if audit_doc is not None else (_read_json(WEEKLY_AUDIT_JSON, {}) or {})
    stats = doc.get("stats") or {}
    uzi = stats.get("uziCounterfactual") or {}
    arena = stats.get("arenaAudit") or {}
    acct = arena.get("accounting") or {}
    rep = doc.get("latestReport") or {}
    return {
        "asOfDate": doc.get("asOfDate") or "",
        "updatedAt": doc.get("updatedAt") or "",
        "accountingOk": bool(acct.get("allPassed", True)),
        "anomalyCount": int(acct.get("anomalyCount") or 0),
        "uziSampleStatus": uzi.get("sampleStatus") or "accumulating",
        "uziSampleLabel": uzi.get("sampleStatusLabel") or "",
        "uziMatured5d": int((uzi.get("maturedCounts") or {}).get("d5") or 0),
        "alpha5dVsRed": (uzi.get("counterfactual") or {}).get("top2MinusRed5dPct"),
        "latestReportDate": rep.get("date") or "",
        "latestHeadline": rep.get("headline") or "",
        "proposalCount": len(rep.get("iterationProposals") or []),
    }


def main():
    ap = argparse.ArgumentParser(description="每周赛场 + UZI 反事实确定性审计引擎")
    ap.add_argument("--build-stats", action="store_true", help="刷新并落盘 observatory/data/weekly_audit.json 的确定性硬账统计")
    ap.add_argument("--print-brief", action="store_true", help="输出紧凑确定性统计 JSON 供 Gemini Task 引用（严禁口算）")
    ap.add_argument("--apply", metavar="JSON_PATH", help="合入 Gemini Task 生成的 weeklyAudit JSON")
    ap.add_argument("--out", metavar="PATH", help="将 --print-brief 输出写入指定路径")
    args = ap.parse_args()

    acted = False
    if args.build_stats:
        doc = load_or_build_audit_doc(preserve_llm=True)
        txt = json.dumps(doc, ensure_ascii=False, indent=2)
        _assert_clean(txt, str(WEEKLY_AUDIT_JSON))
        WEEKLY_AUDIT_JSON.write_text(txt + "\n", encoding="utf-8", newline="\n")
        acct = doc["stats"]["arenaAudit"]["accounting"]
        uzi = doc["stats"]["uziCounterfactual"]
        print(
            f"[weekly-audit] Built {WEEKLY_AUDIT_JSON} | asOf={doc['asOfDate']} | "
            f"accounting_ok={acct['allPassed']} ({acct['checkedAccounts']} accts) | "
            f"uzi_status={uzi['sampleStatus']} (entries={uzi['totalEntries']}, d5={uzi['maturedCounts']['d5']})"
        )
        acted = True

    if args.apply:
        p = pathlib.Path(args.apply)
        raw_text = p.read_text(encoding="utf-8-sig")
        _assert_clean(raw_text, str(p))
        payload = json.loads(raw_text)
        wa = payload.get("weeklyAudit") if isinstance(payload.get("weeklyAudit"), dict) else payload
        tdate = str(payload.get("date") or wa.get("date") or _today_bj()).strip()
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", tdate):
            raise ValueError(f"Invalid trade date in weeklyAudit payload: {tdate!r}")
        doc = merge_weekly_audit_payload(wa, tdate)
        print(f"[weekly-audit] Merged weeklyAudit for {tdate} -> {WEEKLY_AUDIT_JSON}")
        acted = True

    if args.print_brief:
        stats = compute_deterministic_stats()
        txt = json.dumps(stats, ensure_ascii=False, indent=2)
        if args.out:
            out_p = pathlib.Path(args.out)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            out_p.write_text(txt + "\n", encoding="utf-8", newline="\n")
            print(f"[weekly-audit] Wrote deterministic brief -> {out_p} ({len(txt)} bytes)")
        else:
            print(txt)
        acted = True

    if not acted:
        ap.print_help()


if __name__ == "__main__":
    main()
