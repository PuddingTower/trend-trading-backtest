#!/usr/bin/env python3
"""
中国 A 股与国内商品期货权威交易日历与时段引擎 (trading_calendar.py)
====================================================================
纯标准库实现（零第三方依赖），统一管理：
  1. 2026-2027 年法定节假日休市日（支持同目录 custom_holidays.json 与环境变量 CN_CUSTOM_HOLIDAYS 覆盖）；
  2. A 股交易日推演、最新已收盘交易日、当前活跃交易日与盘中开闭市判定；
  3. 国内商品期货“法定节假日前一交易日无夜盘”规则与精准日/夜盘时段路由；
  4. A 股盘中已开盘分钟数与等效全天成交量折算（避免早盘半小时量比 0.28x 误杀 B1 突破信号）。
"""

from __future__ import annotations

import datetime as dt
import json
import os
import pathlib
from typing import Iterable, Optional, Set, Union

BJ_TZ = dt.timezone(dt.timedelta(hours=8))
SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
CUSTOM_HOLIDAYS_PATH = SCRIPT_DIR / "custom_holidays.json"


def _expand_range(start_ymd: str, end_ymd: str) -> Set[str]:
    cur = dt.date.fromisoformat(start_ymd)
    end = dt.date.fromisoformat(end_ymd)
    out: Set[str] = set()
    while cur <= end:
        out.add(cur.isoformat())
        cur += dt.timedelta(days=1)
    return out


# 2026-2027 年中国沪深交易所与国内商品期货交易所法定节假日休市日（含对应工作日休市段）
_DEFAULT_CN_HOLIDAYS: Set[str] = (
    # 2026 年
    _expand_range("2026-01-01", "2026-01-03")
    | _expand_range("2026-02-15", "2026-02-23")
    | _expand_range("2026-04-04", "2026-04-06")
    | _expand_range("2026-05-01", "2026-05-05")
    | _expand_range("2026-06-19", "2026-06-21")
    | _expand_range("2026-09-25", "2026-09-27")
    | _expand_range("2026-10-01", "2026-10-07")
    # 2027 年（元旦、春节除夕至初七、清明、劳动节、端午、中秋、国庆）
    | _expand_range("2027-01-01", "2027-01-03")
    | _expand_range("2027-02-05", "2027-02-12")
    | _expand_range("2027-04-05", "2027-04-05")
    | _expand_range("2027-05-03", "2027-05-05")
    | _expand_range("2027-06-09", "2027-06-09")
    | _expand_range("2027-09-15", "2027-09-15")
    | _expand_range("2027-10-01", "2027-10-07")
)


def _load_holidays() -> Set[str]:
    holidays = set(_DEFAULT_CN_HOLIDAYS)
    if CUSTOM_HOLIDAYS_PATH.exists():
        try:
            raw = json.loads(CUSTOM_HOLIDAYS_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                holidays.update(str(x).strip() for x in raw if isinstance(x, str) and len(x.strip()) == 10)
            elif isinstance(raw, dict):
                add_list = raw.get("add") or raw.get("holidays") or []
                rem_list = raw.get("remove") or []
                holidays.update(str(x).strip() for x in add_list if isinstance(x, str) and len(x.strip()) == 10)
                for r in rem_list:
                    holidays.discard(str(r).strip())
        except Exception:
            pass
    env_raw = (os.environ.get("CN_CUSTOM_HOLIDAYS") or "").strip()
    if env_raw:
        for tok in env_raw.split(","):
            tok = tok.strip()
            if len(tok) == 10:
                holidays.add(tok)
    return holidays


CN_HOLIDAYS: Set[str] = _load_holidays()


def now_bj() -> dt.datetime:
    """返回当前北京时间 (UTC+8)。"""
    return dt.datetime.now(BJ_TZ)


def now_bj_iso() -> str:
    return now_bj().isoformat(timespec="seconds")


def _to_date(ymd: Union[str, dt.date, dt.datetime]) -> dt.date:
    if isinstance(ymd, dt.datetime):
        return ymd.astimezone(BJ_TZ).date() if ymd.tzinfo else ymd.date()
    if isinstance(ymd, dt.date):
        return ymd
    s = str(ymd or "").strip()[:10]
    return dt.date.fromisoformat(s)


def is_cn_holiday(ymd: Union[str, dt.date]) -> bool:
    return _to_date(ymd).isoformat() in CN_HOLIDAYS


def is_cn_trading_day(ymd: Union[str, dt.date]) -> bool:
    """周一至周五且不在法定休市日表 CN_HOLIDAYS 中。"""
    d = _to_date(ymd)
    if d.weekday() >= 5:
        return False
    return d.isoformat() not in CN_HOLIDAYS


def next_cn_trading_day(ymd: Union[str, dt.date]) -> str:
    d = _to_date(ymd) + dt.timedelta(days=1)
    while not is_cn_trading_day(d):
        d += dt.timedelta(days=1)
    return d.isoformat()


def prev_cn_trading_day(ymd: Union[str, dt.date]) -> str:
    d = _to_date(ymd) - dt.timedelta(days=1)
    while not is_cn_trading_day(d):
        d -= dt.timedelta(days=1)
    return d.isoformat()


def _ensure_bj(now: Optional[dt.datetime]) -> dt.datetime:
    if now is None:
        return now_bj()
    return now.astimezone(BJ_TZ) if now.tzinfo else now.replace(tzinfo=BJ_TZ)


def latest_closed_cn_trading_day(now: Optional[dt.datetime] = None) -> str:
    """若当前为交易日且 >= 15:05 CST 返回当日，否则返回前一交易日。"""
    nb = _ensure_bj(now)
    d = nb.date()
    if is_cn_trading_day(d) and (nb.hour > 15 or (nb.hour == 15 and nb.minute >= 5)):
        return d.isoformat()
    return prev_cn_trading_day(d)


def expected_active_cn_trade_date(now: Optional[dt.datetime] = None) -> str:
    """若当前为交易日且 >= 09:25 CST 返回当日，否则返回最新已收盘交易日。"""
    nb = _ensure_bj(now)
    d = nb.date()
    if is_cn_trading_day(d) and (nb.hour > 9 or (nb.hour == 9 and nb.minute >= 25)):
        return d.isoformat()
    return latest_closed_cn_trading_day(nb)


def is_cn_intraday_open(now: Optional[dt.datetime] = None) -> bool:
    """交易日 09:25 <= HH:MM < 15:05 CST。"""
    nb = _ensure_bj(now)
    if not is_cn_trading_day(nb.date()):
        return False
    hm = nb.hour * 60 + nb.minute
    return (9 * 60 + 25) <= hm < (15 * 60 + 5)


def is_cn_market_trading_hours(now: Optional[dt.datetime] = None) -> bool:
    """交易日 09:25 <= HH:MM <= 15:05（含午间休市时段用于前端/巡检显示）。"""
    return is_cn_intraday_open(now)


def has_futures_night_session(ymd: Union[str, dt.date]) -> bool:
    """
    判断指定日期当晚 21:00 是否有国内商品期货夜盘：
      - 当日须为交易日；
      - 次自然日不能是法定节假日首日（如 2026-12-31 次日 2027-01-01 为元旦，无夜盘）；
      - 下一周一/工作日（若今日为周五则看下周一）也不能是法定节假日（如清明前周五无夜盘）。
    """
    d = _to_date(ymd)
    if not is_cn_trading_day(d):
        return False
    next_cal_day = d + dt.timedelta(days=1)
    if is_cn_holiday(next_cal_day):
        return False
    next_wd = next_cal_day
    while next_wd.weekday() >= 5:
        next_wd += dt.timedelta(days=1)
    if is_cn_holiday(next_wd):
        return False
    return True


def next_futures_session(last_session: str) -> str:
    """严格遵循中国法定节假日与节前无夜盘规则推演下一期货交易时段。"""
    s = str(last_session or "").strip()
    if s.endswith("_day"):
        d_part = s[:-4]
        if has_futures_night_session(d_part):
            return f"{d_part}_night"
        return f"{next_cn_trading_day(d_part)}_day"
    if s.endswith("_night"):
        d_part = s[:-6]
        return f"{next_cn_trading_day(d_part)}_day"
    return f"{next_cn_trading_day(s[:10])}_day"


def latest_expected_closed_futures_session(now: Optional[dt.datetime] = None) -> str:
    """计算当前北京时间最近一个应已收盘的期货时段（day 收盘>=15:05，night 收盘>=次日02:35）。"""
    nb = _ensure_bj(now)
    d = nb.date()
    hm = nb.hour * 60 + nb.minute

    if is_cn_trading_day(d):
        if hm >= 15 * 60 + 5:
            return f"{d.isoformat()}_day"
        if hm >= 2 * 60 + 35:
            prev_d = prev_cn_trading_day(d)
            if has_futures_night_session(prev_d):
                return f"{prev_d}_night"
            return f"{prev_d}_day"
        prev_d = prev_cn_trading_day(d)
        prev_prev = prev_cn_trading_day(prev_d)
        if prev_d == (d - dt.timedelta(days=1)).isoformat() and has_futures_night_session(prev_d):
            return f"{prev_d}_day"
        return f"{prev_prev}_night" if has_futures_night_session(prev_prev) else f"{prev_d}_day"

    # 非交易日（周末或节假日）：检查是否是周六凌晨02:35后（周五夜盘刚收盘）
    prev_d = prev_cn_trading_day(d)
    if prev_d == (d - dt.timedelta(days=1)).isoformat():
        if hm >= 2 * 60 + 35 and has_futures_night_session(prev_d):
            return f"{prev_d}_night"
        return f"{prev_d}_day"
    return f"{prev_d}_night" if has_futures_night_session(prev_d) else f"{prev_d}_day"


def cn_elapsed_trading_minutes(now: Optional[dt.datetime] = None) -> float:
    """计算今日 A 股连续竞价已开盘分钟数 (0..240)。"""
    nb = _ensure_bj(now)
    if not is_cn_trading_day(nb.date()):
        return 0.0
    cur_m = nb.hour * 60.0 + nb.minute + nb.second / 60.0
    if cur_m <= 9 * 60 + 30:
        return 0.0
    if cur_m < 11 * 60 + 30:
        return cur_m - (9 * 60 + 30)
    if cur_m < 13 * 60:
        return 120.0
    if cur_m < 15 * 60:
        return 120.0 + (cur_m - 13 * 60)
    return 240.0


def project_intraday_full_day_volume(
    raw_vol: float,
    bar_date: str,
    now: Optional[dt.datetime] = None,
) -> float:
    """
    若 bar_date 为今日盘中未收盘 K 线，按已开盘分钟数折算等效全天成交量/额（封顶 6x），
    呼应耿鬼 1.0 EP10 早盘真实开盘量比口径，避免早盘 30 分钟量比 0.28x 误杀 B1 放量突破。
    收盘后或历史日期严格返回原始 raw_vol。
    """
    nb = _ensure_bj(now)
    if str(bar_date or "") != nb.date().isoformat():
        return float(raw_vol)
    if not is_cn_trading_day(nb.date()):
        return float(raw_vol)
    elapsed = cn_elapsed_trading_minutes(nb)
    if 0.0 < elapsed < 240.0:
        mult = min(6.0, 240.0 / max(15.0, elapsed))
        return float(raw_vol) * mult
    return float(raw_vol)


def list_trading_days_between(start_ymd: str, end_ymd: str) -> list[str]:
    cur = _to_date(start_ymd)
    end = _to_date(end_ymd)
    out: list[str] = []
    while cur <= end:
        if is_cn_trading_day(cur):
            out.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return out


def self_test() -> dict:
    assert is_cn_trading_day("2026-12-22") is True
    assert is_cn_trading_day("2026-12-26") is False
    assert is_cn_trading_day("2027-01-01") is False
    assert next_cn_trading_day("2026-12-31") == "2027-01-04"
    assert has_futures_night_session("2026-12-31") is False
    assert has_futures_night_session("2026-12-22") is True
    assert next_futures_session("2026-12-31_day") == "2027-01-04_day"
    assert next_futures_session("2026-12-22_day") == "2026-12-22_night"
    assert next_futures_session("2026-12-22_night") == "2026-12-23_day"
    assert next_futures_session("2026-12-25_night") == "2026-12-28_day"
    assert abs(cn_elapsed_trading_minutes(dt.datetime(2026, 12, 22, 10, 0, tzinfo=BJ_TZ)) - 30.0) < 0.01
    assert abs(cn_elapsed_trading_minutes(dt.datetime(2026, 12, 22, 12, 0, tzinfo=BJ_TZ)) - 120.0) < 0.01
    assert abs(cn_elapsed_trading_minutes(dt.datetime(2026, 12, 22, 14, 0, tzinfo=BJ_TZ)) - 180.0) < 0.01
    assert abs(cn_elapsed_trading_minutes(dt.datetime(2026, 12, 22, 15, 5, tzinfo=BJ_TZ)) - 240.0) < 0.01
    proj_30m = project_intraday_full_day_volume(100.0, "2026-12-22", dt.datetime(2026, 12, 22, 10, 0, tzinfo=BJ_TZ))
    assert abs(proj_30m - 600.0) < 0.01  # capped at 6x
    proj_1h = project_intraday_full_day_volume(100.0, "2026-12-22", dt.datetime(2026, 12, 22, 10, 30, tzinfo=BJ_TZ))
    assert abs(proj_1h - 400.0) < 0.01
    proj_eod = project_intraday_full_day_volume(100.0, "2026-12-22", dt.datetime(2026, 12, 22, 15, 10, tzinfo=BJ_TZ))
    assert abs(proj_eod - 100.0) < 0.01
    return {"ok": True, "holidayCount": len(CN_HOLIDAYS)}


if __name__ == "__main__":
    print(json.dumps(self_test(), ensure_ascii=False, indent=2))
