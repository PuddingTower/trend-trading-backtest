#!/usr/bin/env python3
"""
策略灵感打假孵化数据管理 (Strategy Incubator Store · A3.2)
==========================================================
管理 observatory/data/strategy_incubator.json：
  - 接收 Gemini Task 通过 `strategyIncubator` 载荷提交的打假实验卡片
  - 保留最近 40 条历史实验（按 submittedAt / date 倒序，按 ideaId/ruleHash 去重）
  - 严格拦截密钥与私有持仓标识，严禁污染公开仓库
"""

import argparse
import datetime as dt
import json
import pathlib
import re
from typing import Any

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
DATA_DIR = SCRIPT_DIR.parent / "data"
INCUBATOR_JSON = DATA_DIR / "strategy_incubator.json"

ALLOWED_VERDICTS = {"PASS", "WATCH", "OVERFIT", "COST_KILLED", "INSUFFICIENT_TRADES", "INVALID"}
SECRET_RE = re.compile(
    r"(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}"
    r"|AIza[0-9A-Za-z\-_]{30,}|CandleLedger_PrivateWatch|private_watch_positions)",
    re.IGNORECASE,
)


def _now_bj_iso() -> str:
    return dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")


def _assert_clean(text: str, label: str) -> None:
    if SECRET_RE.search(text or ""):
        raise RuntimeError(f"Secret or private marker detected in {label}; aborted!")


def _default_doc() -> dict:
    return {
        "version": "1.0",
        "updatedAt": _now_bj_iso(),
        "inboxDocTitle": "CandleLedger_StrategyIdea_Inbox",
        "stats": {
            "total": 0,
            "pass": 0,
            "watch": 0,
            "overfit": 0,
            "costKilled": 0,
            "invalidOrShort": 0,
        },
        "latestDate": "",
        "latestHeadline": "投递箱待命：将策略想法或链接写入 Google Doc CandleLedger_StrategyIdea_Inbox，每晚自动翻译为 .rule.json 并跑真实样本外+滑点打假。",
        "entries": [],
    }


def load_incubator_doc() -> dict:
    if not INCUBATOR_JSON.exists():
        return _default_doc()
    try:
        doc = json.loads(INCUBATOR_JSON.read_text(encoding="utf-8-sig"))
        if isinstance(doc, dict) and isinstance(doc.get("entries"), list):
            return doc
    except Exception:
        pass
    return _default_doc()


def _recompute_stats(entries: list) -> dict:
    return {
        "total": len(entries),
        "pass": sum(1 for e in entries if e.get("verdict") == "PASS"),
        "watch": sum(1 for e in entries if e.get("verdict") == "WATCH"),
        "overfit": sum(1 for e in entries if e.get("verdict") == "OVERFIT"),
        "costKilled": sum(1 for e in entries if e.get("verdict") == "COST_KILLED"),
        "invalidOrShort": sum(1 for e in entries if e.get("verdict") in ("INVALID", "INSUFFICIENT_TRADES")),
    }


def _sanitize_entry(raw: dict, trade_date: str, idx: int) -> dict:
    verdict = str(raw.get("verdict") or "WATCH").strip().upper()
    if verdict not in ALLOWED_VERDICTS:
        verdict = "WATCH"
    label_map = {
        "PASS": "通过打假门禁",
        "WATCH": "边缘待观察",
        "OVERFIT": "样本外失效淘汰",
        "COST_KILLED": "滑点击穿淘汰",
        "INSUFFICIENT_TRADES": "样本不足",
        "INVALID": "规则非法",
    }
    rule_id = str(raw.get("ruleId") or raw.get("id") or f"idea_{trade_date}_{idx}").strip()[:64]
    rule_hash = str(raw.get("ruleHash") or "").strip()[:32]
    idea_id = str(raw.get("ideaId") or f"{trade_date}:{rule_id}:{rule_hash[:8]}").strip()[:80]
    summary = raw.get("summary") if isinstance(raw.get("summary"), dict) else {}
    mc = raw.get("monteCarlo") if isinstance(raw.get("monteCarlo"), dict) else None
    rule_json = raw.get("ruleJson") if isinstance(raw.get("ruleJson"), dict) else (
        raw.get("normalizedRule") if isinstance(raw.get("normalizedRule"), dict) else None
    )
    symbols = raw.get("symbols") if isinstance(raw.get("symbols"), list) else []

    return {
        "ideaId": idea_id,
        "date": str(raw.get("date") or trade_date).strip(),
        "title": str(raw.get("title") or raw.get("ruleName") or rule_id).strip()[:90],
        "source": str(raw.get("source") or "CandleLedger_StrategyIdea_Inbox").strip()[:80],
        "hypothesis": str(raw.get("hypothesis") or "").strip()[:240],
        "ruleId": rule_id,
        "ruleHash": rule_hash,
        "dataSource": str(raw.get("dataSource") or "fixtures").strip()[:32],
        "verdict": verdict,
        "verdictLabel": str(raw.get("verdictLabel") or label_map[verdict]).strip()[:32],
        "verdictReason": str(raw.get("verdictReason") or "").strip()[:320],
        "criticNotes": str(raw.get("criticNotes") or "").strip()[:320],
        "summary": summary,
        "monteCarlo": mc,
        "topSymbols": symbols[:8],
        "ruleJson": rule_json,
        "evaluatedAt": str(raw.get("evaluatedAt") or _now_bj_iso()),
    }


def merge_incubator_payload(raw_payload: dict, trade_date: str) -> dict:
    if not isinstance(raw_payload, dict):
        raise ValueError("strategyIncubator payload must be a JSON object")
    _assert_clean(json.dumps(raw_payload, ensure_ascii=False), "strategyIncubator")

    doc = load_incubator_doc()
    raw_entries = raw_payload.get("entries")
    if not isinstance(raw_entries, list):
        raw_entries = [raw_payload] if raw_payload.get("verdict") or raw_payload.get("ruleId") else []

    new_entries = [
        _sanitize_entry(it, trade_date, idx)
        for idx, it in enumerate(raw_entries, start=1)
        if isinstance(it, dict)
    ]
    seen_ids = {e["ideaId"] for e in new_entries}
    merged = new_entries + [e for e in (doc.get("entries") or []) if e.get("ideaId") not in seen_ids]
    merged.sort(key=lambda e: (str(e.get("date") or ""), str(e.get("evaluatedAt") or "")), reverse=True)
    merged = merged[:40]

    doc["updatedAt"] = _now_bj_iso()
    doc["latestDate"] = trade_date if new_entries else (merged[0]["date"] if merged else doc.get("latestDate") or "")
    if raw_payload.get("headline"):
        doc["latestHeadline"] = str(raw_payload["headline"]).strip()[:200]
    elif new_entries:
        p_cnt = sum(1 for e in new_entries if e["verdict"] == "PASS")
        doc["latestHeadline"] = f"{trade_date} 检验 {len(new_entries)} 个策略灵感：{p_cnt} 通过 / {len(new_entries) - p_cnt} 淘汰或观察"
    doc["entries"] = merged
    doc["stats"] = _recompute_stats(merged)

    out_text = json.dumps(doc, ensure_ascii=False, indent=2)
    _assert_clean(out_text, str(INCUBATOR_JSON))
    INCUBATOR_JSON.parent.mkdir(parents=True, exist_ok=True)
    INCUBATOR_JSON.write_text(out_text + "\n", encoding="utf-8", newline="\n")
    return doc


def ensure_incubator_file() -> dict:
    doc = load_incubator_doc()
    if not INCUBATOR_JSON.exists():
        INCUBATOR_JSON.parent.mkdir(parents=True, exist_ok=True)
        INCUBATOR_JSON.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    return doc


def build_incubator_portal_meta(doc: dict = None) -> dict:
    doc = doc if doc is not None else load_incubator_doc()
    st = doc.get("stats") or {}
    entries = doc.get("entries") or []
    latest = entries[0] if entries else None
    return {
        "updatedAt": doc.get("updatedAt") or "",
        "latestDate": doc.get("latestDate") or "",
        "latestHeadline": doc.get("latestHeadline") or "",
        "total": int(st.get("total") or 0),
        "passCount": int(st.get("pass") or 0),
        "killedCount": int(st.get("overfit") or 0) + int(st.get("costKilled") or 0),
        "latestEntry": {
            "title": latest.get("title") or "",
            "verdict": latest.get("verdict") or "",
            "verdictLabel": latest.get("verdictLabel") or "",
        } if latest else None,
    }


def main():
    ap = argparse.ArgumentParser(description="策略灵感自动打假孵化数据管理")
    ap.add_argument("--init", action="store_true", help="初始化空的 strategy_incubator.json")
    ap.add_argument("--apply", metavar="JSON_PATH", help="合入 Gemini Task 生成的 strategyIncubator JSON")
    args = ap.parse_args()

    if args.init:
        doc = ensure_incubator_file()
        print(f"[incubator] Ready -> {INCUBATOR_JSON} (entries={len(doc['entries'])})")
    if args.apply:
        p = pathlib.Path(args.apply)
        raw = json.loads(p.read_text(encoding="utf-8-sig"))
        sub = raw.get("strategyIncubator") if isinstance(raw.get("strategyIncubator"), dict) else raw
        tdate = str(raw.get("date") or sub.get("date") or dt.date.today().isoformat())
        doc = merge_incubator_payload(sub, tdate)
        print(f"[incubator] Merged {tdate} -> total={doc['stats']['total']}, pass={doc['stats']['pass']}")


if __name__ == "__main__":
    main()
