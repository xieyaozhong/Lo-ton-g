#!/usr/bin/env python3
"""Build tomorrow + day-after-tomorrow closure likelihood outlook.

This is a heuristic model estimate, not a calibrated statistical probability.
Weather is refreshed on the slower forecast cadence; the latest CWA track is
re-applied every live refresh by rescore_holiday_outlook.py.
"""
from __future__ import annotations

import json
import math
import re
from datetime import timedelta
from pathlib import Path
from typing import Any

import update_typhoon_data as base

OUT = Path("data/typhoon-dashboard.json")


def likelihood_from_score(score: int) -> int:
    if score <= 0:
        return 2
    p = 100.0 / (1.0 + math.exp(-(float(score) - 52.0) / 10.5))
    return int(round(max(2.0, min(97.0, p))))


def status_matches_date(status: str, date_iso: str) -> bool:
    if not status:
        return False
    try:
        _, month, day = date_iso.split("-")
        m = str(int(month)); d = str(int(day))
    except Exception:
        return False
    s = re.sub(r"\s+", "", status)
    return f"{m}/{d}" in s or f"{m}月{d}日" in s


def official_is_closed(status: str) -> bool:
    return base.official_is_closed(status)


def distance_for_date(county: dict[str, Any], typhoons: list[dict[str, Any]], date_iso: str) -> float | None:
    return base.typhoon_distance_for_date(county, typhoons, date_iso)


def model_agreement_for(county: dict[str, Any], wx: dict[str, Any], distance: float | None, ensemble_score: int) -> dict[str, Any]:
    models = wx.get("models") if isinstance(wx, dict) else None
    if not isinstance(models, dict) or not models:
        return {"total": 0, "agree": 0, "band": "single"}
    scores: list[int] = []
    for m_wx in models.values():
        if not isinstance(m_wx, dict):
            continue
        sub = {
            "precip_mm": m_wx.get("p") if m_wx.get("p") is not None else wx.get("precip_mm"),
            "wind_kmh": m_wx.get("w") if m_wx.get("w") is not None else wx.get("wind_kmh"),
            "gust_kmh": m_wx.get("g") if m_wx.get("g") is not None else wx.get("gust_kmh"),
        }
        sc, _ = base.risk_score(county, sub, distance)
        scores.append(sc)
    if not scores:
        return {"total": 0, "agree": 0, "band": "single"}
    target_band = "high" if ensemble_score >= 55 else ("mid" if ensemble_score >= 30 else "low")
    agree = sum(
        1 for sc in scores
        if (target_band == "high" and sc >= 45)
        or (target_band == "mid" and 20 <= sc <= 70)
        or (target_band == "low" and sc < 35)
    )
    return {
        "total": len(scores),
        "agree": agree,
        "min_score": min(scores),
        "max_score": max(scores),
        "band": target_band,
    }


def confidence_for(day_offset: int, wx: dict[str, Any], distance: float | None, agreement: dict[str, Any] | None = None) -> str:
    if not wx:
        return "低"
    total = (agreement or {}).get("total", 0)
    agree = (agreement or {}).get("agree", 0)
    ratio = (agree / total) if total > 0 else 0.5
    if day_offset == 1:
        if distance is not None and ratio >= 0.75:
            return "高"
        if distance is not None or ratio >= 0.75:
            return "較高"
        return "中" if ratio >= 0.5 else "中低"
    if distance is not None and ratio >= 0.75:
        return "中"
    return "中低" if ratio >= 0.5 else "較低"


def weather_from_daily(daily: dict[str, Any]) -> dict[str, dict[str, float | None]]:
    result: dict[str, dict[str, float | None]] = {}
    times = daily.get("time", []) or []
    for i, day in enumerate(times):
        def pick(key: str) -> float | None:
            values = daily.get(key, []) or []
            if i >= len(values) or values[i] is None:
                return None
            return float(values[i])
        result[str(day)] = {
            "precip_mm": pick("precipitation_sum"),
            "wind_kmh": pick("wind_speed_10m_max"),
            "gust_kmh": pick("wind_gusts_10m_max"),
        }
    return result


def fetch_weather_batch() -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Open-Meteo supports comma-separated coordinates, so fetch all 22 counties once."""
    params = {
        "latitude": ",".join(str(c["lat"]) for c in base.COUNTIES),
        "longitude": ",".join(str(c["lon"]) for c in base.COUNTIES),
        "daily": "precipitation_sum,wind_speed_10m_max,wind_gusts_10m_max",
        "forecast_days": 3,
        "timezone": "Asia/Taipei",
    }
    errors: list[str] = []
    try:
        payload = base.get(base.OPEN_METEO, params=params).json()
    except Exception as exc:
        return {c["name"]: {} for c in base.COUNTIES}, [f"batch: {exc}"]

    rows = payload if isinstance(payload, list) else [payload]
    out: dict[str, dict[str, Any]] = {}
    for i, county in enumerate(base.COUNTIES):
        try:
            row = rows[i] if i < len(rows) else {}
            out[county["name"]] = weather_from_daily(row.get("daily", {}) if isinstance(row, dict) else {})
            if not out[county["name"]]:
                errors.append(f"{county['name']}: no daily weather")
        except Exception as exc:
            out[county["name"]] = {}
            errors.append(f"{county['name']}: {exc}")
    return out, errors


def build() -> None:
    if not OUT.exists():
        raise SystemExit("dashboard JSON missing")
    data = json.loads(OUT.read_text(encoding="utf-8"))
    today = base.now_taipei().date()
    dates = [(today + timedelta(days=1)).isoformat(), (today + timedelta(days=2)).isoformat()]
    typhoons = data.get("typhoons", [])
    status_map = {
        row.get("county"): row.get("status", "")
        for row in data.get("official_closures", {}).get("rows", [])
        if isinstance(row, dict)
    }

    prev_weather: dict[tuple[str, str], dict[str, Any]] = {}
    for prev_day in (data.get("holiday_outlook") or {}).get("days", []) or []:
        d_iso = str(prev_day.get("date") or "")
        for item in prev_day.get("counties", []) or []:
            c_name = str(item.get("county") or "")
            c_wx = item.get("weather")
            if d_iso and c_name and isinstance(c_wx, dict) and c_wx:
                prev_weather[(d_iso, c_name)] = c_wx

    weather_by_county, weather_errors = base.fetch_open_meteo_batch(base.COUNTIES)
    any_fresh = False

    days = []
    for day_offset, date_iso in enumerate(dates, start=1):
        counties = []
        for county in base.COUNTIES:
            wx = weather_by_county.get(county["name"], {}).get(date_iso, {})
            if wx:
                any_fresh = True
            else:
                wx = prev_weather.get((date_iso, county["name"]), {})
            distance = distance_for_date(county, typhoons, date_iso)
            score, reasons = base.risk_score(county, wx, distance)
            agreement = model_agreement_for(county, wx, distance, score)
            status = status_map.get(county["name"], "")
            official = official_is_closed(status) and status_matches_date(status, date_iso)
            likelihood = 100 if official else likelihood_from_score(score)
            if official:
                reasons = ["官方已公告該日停班或停課"] + reasons
            compact_wx = {
                k: wx[k] for k in ("precip_mm", "wind_kmh", "gust_kmh", "models_used", "precip_range", "wind_range", "gust_range")
                if k in wx
            }
            counties.append({
                "county": county["name"],
                "date": date_iso,
                "day_offset": day_offset,
                "risk_score": score,
                "likelihood_pct": likelihood,
                "confidence": confidence_for(day_offset, wx, distance, agreement),
                "model_agreement": agreement,
                "official": official,
                "official_status": status if official else "",
                "weather": compact_wx,
                "closest_track_km": round(distance, 1) if distance is not None else None,
                "reasons": reasons[:4],
            })
        counties.sort(key=lambda x: (-int(x["official"]), -x["likelihood_pct"], x["county"]))
        days.append({"date": date_iso, "day_offset": day_offset, "counties": counties})

    prev_updated = (data.get("holiday_outlook") or {}).get("updated_at")
    data["holiday_outlook"] = {
        "model": "heuristic-ensemble-v2",
        "models": [m[2] for m in base.ENSEMBLE_MODELS],
        "updated_at": base.now_taipei().isoformat(timespec="seconds") if any_fresh and not weather_errors else (prev_updated or base.now_taipei().isoformat(timespec="seconds")),
        "non_typhoon": len(typhoons) == 0,
        "days": days,
        "note": "模型估計可能性採 4 模式加權系集（JMA-MSM／ECMWF／ICON／GFS）與逐小時內插颱風路徑距離，套用原本停班停課參考門檻公式產生，並非經歷史樣本校準的統計機率。",
    }
    health = data.setdefault("health", {})
    health["holiday_weather_error_count"] = len(weather_errors)
    health["holiday_weather_errors"] = weather_errors[:5]
    data["schema"] = max(int(data.get("schema", 1)), 5)
    OUT.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("Updated two-day holiday outlook:", ", ".join(dates))


if __name__ == "__main__":
    build()
