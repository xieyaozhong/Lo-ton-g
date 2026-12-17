#!/usr/bin/env python3
"""Build data/typhoon-dashboard.json for the static GitHub Pages dashboard.

Sources:
- JMA disaster-prevention XML feed: live tropical cyclone analysis / 5-day forecast.
- Taiwan DGPA: official suspension of work/classes announcements.
- Open-Meteo: county-level wind/rain forecast used only for a clearly-labeled estimate.
"""

from __future__ import annotations

import json
import math
import os
import re
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import requests
from bs4 import BeautifulSoup

TZ_TAIPEI = timezone(timedelta(hours=8))
HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; Lo-ton-g Typhoon Dashboard/1.0; +https://xieyaozhong.github.io/Lo-ton-g/)"
}
TIMEOUT = 20

JMA_FEED = "https://www.data.jma.go.jp/developer/xml/feed/extra.xml"
DGPA_URL = "https://www.dgpa.gov.tw/typh/daily/nds.html?uid=31"
CWA_TYPHOON_URL = "https://www.cwa.gov.tw/V8/C/P/Typhoon/TY_WARN.html"
CWA_ROUTE_URL = "https://www.cwa.gov.tw/V8/C/P/Typhoon/PTA.html"
CWA_HAZARDS_URL = "https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Warning/W-C0033-001.json"
CWA_RAIN_OBS_URL = "https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Observation/O-A0002-001.json"
CWA_WX_OBS_URL = "https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Observation/O-A0003-001.json"
OPEN_METEO = "https://api.open-meteo.com/v1/forecast"

ENSEMBLE_MODELS: list[tuple[str, float, str]] = [
    ("jma_msm", 0.35, "JMA-MSM"),
    ("ecmwf_ifs", 0.32, "ECMWF"),
    ("icon_seamless", 0.18, "ICON"),
    ("gfs_seamless", 0.15, "GFS"),
]

COUNTIES = [
    {"name": "基隆市", "lat": 25.1283, "lon": 121.7419, "rain": 200},
    {"name": "臺北市", "lat": 25.0375, "lon": 121.5637, "rain": 350},
    {"name": "新北市", "lat": 25.0120, "lon": 121.4657, "rain": 350},
    {"name": "桃園市", "lat": 24.9937, "lon": 121.3010, "rain": 350, "mountain_rain": 200},
    {"name": "新竹市", "lat": 24.8138, "lon": 120.9675, "rain": 350},
    {"name": "新竹縣", "lat": 24.8390, "lon": 121.0177, "rain": 350, "mountain_rain": 200},
    {"name": "苗栗縣", "lat": 24.5602, "lon": 120.8214, "rain": 350, "mountain_rain": 200},
    {"name": "臺中市", "lat": 24.1477, "lon": 120.6736, "rain": 350, "mountain_rain": 200},
    {"name": "彰化縣", "lat": 24.0756, "lon": 120.5440, "rain": 350},
    {"name": "南投縣", "lat": 23.9609, "lon": 120.9719, "rain": 350, "mountain_rain": 200},
    {"name": "雲林縣", "lat": 23.7092, "lon": 120.4313, "rain": 350, "mountain_rain": 200},
    {"name": "嘉義市", "lat": 23.4801, "lon": 120.4491, "rain": 350},
    {"name": "嘉義縣", "lat": 23.4518, "lon": 120.2555, "rain": 350, "mountain_rain": 200},
    {"name": "臺南市", "lat": 22.9997, "lon": 120.2270, "rain": 350},
    {"name": "高雄市", "lat": 22.6273, "lon": 120.3014, "rain": 350, "mountain_rain": 200},
    {"name": "屏東縣", "lat": 22.5519, "lon": 120.5488, "rain": 350},
    {"name": "宜蘭縣", "lat": 24.7021, "lon": 121.7378, "rain": 350},
    {"name": "花蓮縣", "lat": 23.9911, "lon": 121.6112, "rain": 350},
    {"name": "臺東縣", "lat": 22.7554, "lon": 121.1500, "rain": 350, "mountain_rain": 200},
    {"name": "澎湖縣", "lat": 23.5712, "lon": 119.5793, "rain": 350},
    {"name": "金門縣", "lat": 24.4368, "lon": 118.3186, "rain": 350},
    {"name": "連江縣", "lat": 26.1605, "lon": 119.9517, "rain": 200},
]

NAME_ALIASES = {"台北市": "臺北市", "台中市": "臺中市", "台南市": "臺南市", "台東縣": "臺東縣"}


def now_taipei() -> datetime:
    return datetime.now(TZ_TAIPEI)


def iso(dt: datetime | None) -> str | None:
    return dt.isoformat(timespec="seconds") if dt else None


def get(url: str, retries: int = 2, **kwargs: Any) -> requests.Response:
    last_exc: Exception | None = None
    for attempt in range(retries + 1):
        try:
            r = requests.get(url, headers=HEADERS, timeout=TIMEOUT, **kwargs)
            r.raise_for_status()
            return r
        except requests.RequestException as exc:
            last_exc = exc
            if attempt < retries:
                time.sleep(1.5 * (attempt + 1))
    assert last_exc is not None
    raise last_exc


def decode_response_text(r: requests.Response) -> str:
    content_type = r.headers.get("content-type", "").lower()
    if "charset=" not in content_type:
        r.encoding = r.apparent_encoding or "utf-8"
    return r.text


def text_of(el: ET.Element | None) -> str:
    return (el.text or "").strip() if el is not None else ""


def find_first(root: ET.Element | None, local_name: str) -> ET.Element | None:
    if root is None:
        return None
    for el in root.iter():
        if el.tag.split("}")[-1] == local_name:
            return el
    return None


def find_all(root: ET.Element | None, local_name: str) -> list[ET.Element]:
    if root is None:
        return []
    return [el for el in root.iter() if el.tag.split("}")[-1] == local_name]


def parse_coord(value: str) -> tuple[float, float] | None:
    m = re.search(r"([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/?", value.strip())
    if not m:
        return None
    return float(m.group(1)), float(m.group(2))


def parse_jma_datetime(value: str) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value).astimezone(TZ_TAIPEI)
    except ValueError:
        return None


def child_text_by_type(root: ET.Element | None, local_name: str, type_contains: str | None = None) -> str:
    for el in find_all(root, local_name):
        if type_contains is None or type_contains in el.attrib.get("type", ""):
            if text_of(el):
                return text_of(el)
    return ""


def parse_typhoon_xml(xml_text: str, source_url: str) -> dict[str, Any] | None:
    root = ET.fromstring(xml_text)
    event_id = text_of(find_first(root, "EventID"))
    report_time = parse_jma_datetime(text_of(find_first(root, "ReportDateTime")))
    infos = find_all(root, "MeteorologicalInfo")
    if not infos:
        return None

    actual = infos[0]
    name_part = find_first(actual, "TyphoonNamePart")
    name = text_of(find_first(name_part, "Name"))
    number = text_of(find_first(name_part, "Number"))
    remark = text_of(find_first(name_part, "Remark"))
    typhoon_class = child_text_by_type(actual, "TyphoonClass")
    intensity = child_text_by_type(actual, "IntensityClass")
    area_class = child_text_by_type(actual, "AreaClass")

    if any(k in remark for k in ("消滅", "温帯低気圧化", "熱帯低気圧化")):
        return None
    if "温帯低気圧" in typhoon_class:
        return None

    track: list[dict[str, Any]] = []
    for info in infos:
        dt_el = find_first(info, "DateTime")
        point_time = parse_jma_datetime(text_of(dt_el))
        point_type = dt_el.attrib.get("type", "") if dt_el is not None else ""
        coord = None
        coord_desc = ""
        for c in find_all(info, "Coordinate"):
            if "中心位置（度）" in c.attrib.get("type", ""):
                coord = parse_coord(text_of(c))
                coord_desc = c.attrib.get("description", "")
                if coord:
                    break
        if not coord:
            continue

        center = find_first(info, "CenterPart")
        pressure = None
        direction = ""
        speed_kmh = None
        location = ""
        if center is not None:
            location = text_of(find_first(center, "Location"))
            direction = child_text_by_type(center, "Direction", "移動方向")
            for s in find_all(center, "Speed"):
                if s.attrib.get("unit") == "km/h":
                    try:
                        speed_kmh = float(text_of(s))
                    except ValueError:
                        pass
            for p in find_all(center, "Pressure"):
                if "中心気圧" in p.attrib.get("type", ""):
                    try:
                        pressure = int(float(text_of(p)))
                    except ValueError:
                        pass

        radius_km = None
        for radius in find_all(info, "Radius"):
            if radius.attrib.get("unit") == "km" and "予報円" in radius.attrib.get("type", ""):
                try:
                    radius_km = float(text_of(radius))
                    break
                except ValueError:
                    pass

        max_wind_ms = None
        max_gust_ms = None
        for wind in find_all(info, "WindSpeed"):
            if wind.attrib.get("unit") != "m/s":
                continue
            try:
                value = float(text_of(wind))
            except ValueError:
                continue
            t = wind.attrib.get("type", "")
            if "最大瞬間風速" in t:
                max_gust_ms = value
            elif "最大風速" in t:
                max_wind_ms = value

        track.append({
            "time": iso(point_time), "kind": "actual" if "実況" in point_type else "forecast",
            "lat": coord[0], "lon": coord[1], "coord_description": coord_desc,
            "location": location, "pressure_hpa": pressure, "direction": direction,
            "speed_kmh": speed_kmh, "max_wind_ms": max_wind_ms, "max_gust_ms": max_gust_ms,
            "forecast_radius_km": radius_km,
        })

    if not track:
        return None
    current = next((p for p in track if p["kind"] == "actual"), track[0])
    return {
        "event_id": event_id,
        "number": number,
        "name": name or ("Tropical Depression" if "熱帯低気圧" in typhoon_class else "Tropical Cyclone"),
        "remark": remark, "class": typhoon_class, "intensity": intensity, "area_class": area_class,
        "report_time": iso(report_time), "current": current, "track": track, "source_url": source_url,
    }


def fetch_typhoons() -> tuple[list[dict[str, Any]], str | None]:
    root = ET.fromstring(get(JMA_FEED).text)
    entries = [el for el in root.iter() if el.tag.split("}")[-1] == "entry"]
    candidates: list[tuple[datetime, str]] = []
    now = datetime.now(timezone.utc)
    for entry in entries:
        title = text_of(find_first(entry, "title"))
        if "台風解析・予報情報（５日予報）" not in title:
            continue
        updated = text_of(find_first(entry, "updated"))
        try:
            updated_dt = datetime.fromisoformat(updated.replace("Z", "+00:00"))
        except ValueError:
            continue
        if now - updated_dt > timedelta(days=3):
            continue
        href = ""
        for link in find_all(entry, "link"):
            if link.attrib.get("type") == "application/xml" and link.attrib.get("href"):
                href = link.attrib["href"]
                break
        if href:
            candidates.append((updated_dt, href))

    candidates.sort(reverse=True)
    systems: dict[str, dict[str, Any]] = {}
    newest: datetime | None = None
    for updated_dt, href in candidates[:24]:
        try:
            parsed = parse_typhoon_xml(get(href).text, href)
        except Exception as exc:
            print(f"JMA parse warning: {href}: {exc}")
            continue
        if not parsed:
            continue
        key = parsed.get("event_id") or href
        if key not in systems:
            systems[key] = parsed
            newest = max(newest, updated_dt) if newest else updated_dt
    return list(systems.values()), iso(newest.astimezone(TZ_TAIPEI)) if newest else None


def normalize_county(value: str) -> str:
    clean = re.sub(r"\s+", "", value)
    clean = NAME_ALIASES.get(clean, clean)
    for c in COUNTIES:
        if clean.startswith(c["name"]):
            return c["name"]
    return clean


def fetch_dgpa() -> dict[str, Any]:
    html = decode_response_text(get(DGPA_URL))
    soup = BeautifulSoup(html, "html.parser")
    text = soup.get_text("\n", strip=True)
    update_match = re.search(r"更新時間[:：]\s*([0-9/\- :]+)", text)
    update_text = update_match.group(1).strip() if update_match else ""
    valid_names = {c["name"] for c in COUNTIES}
    rows: dict[str, str] = {}
    for tr in soup.find_all("tr"):
        cells = [re.sub(r"\s+", " ", td.get_text(" ", strip=True)).strip() for td in tr.find_all(["th", "td"])]
        if len(cells) < 2:
            continue
        county = normalize_county(cells[0])
        if county in valid_names:
            rows[county] = cells[1]
    return {
        "fetch_ok": True,
        "updated_text": update_text,
        "no_notice": "無停班停課訊息" in text,
        "rows": rows,
        "source_url": DGPA_URL,
    }


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0088
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dlambda / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def _parse_iso_taipei(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(TZ_TAIPEI)
    except ValueError:
        return None


def typhoon_distance_for_date(county: dict[str, Any], typhoons: list[dict[str, Any]], target_date: str) -> float | None:
    """Compute minimum distance (km) on target_date using hourly linear track interpolation."""
    try:
        day_start = datetime.fromisoformat(f"{target_date}T00:00:00+08:00")
    except ValueError:
        return None
    day_end = day_start + timedelta(hours=23, minutes=59, seconds=59)

    distances: list[float] = []
    for ty in typhoons:
        pts: list[tuple[datetime, float, float]] = []
        for p in ty.get("track", []) or []:
            dt = _parse_iso_taipei(p.get("time"))
            lat, lon = p.get("lat"), p.get("lon")
            if dt is not None and lat is not None and lon is not None:
                pts.append((dt, float(lat), float(lon)))
        pts.sort(key=lambda item: item[0])
        if not pts:
            continue

        # Check discrete fixes on target_date
        for dt, lat, lon in pts:
            if day_start <= dt <= day_end:
                distances.append(haversine_km(county["lat"], county["lon"], lat, lon))

        # Interpolate hourly along every segment spanning across or inside target_date
        for (t0, lat0, lon0), (t1, lat1, lon1) in zip(pts, pts[1:]):
            span = (t1 - t0).total_seconds()
            if span <= 0 or t1 < day_start or t0 > day_end:
                continue
            steps = max(1, int(math.ceil(span / 3600.0)))
            for s in range(1, steps):
                frac = s / steps
                ts = t0 + timedelta(seconds=span * frac)
                if day_start <= ts <= day_end:
                    ilat = lat0 + (lat1 - lat0) * frac
                    ilon = lon0 + (lon1 - lon0) * frac
                    distances.append(haversine_km(county["lat"], county["lon"], ilat, ilon))
    return min(distances) if distances else None


def parse_open_meteo_daily(daily: dict[str, Any]) -> dict[str, Any]:
    days: dict[str, Any] = {}
    for i, day in enumerate(daily.get("time", []) or []):
        def pick(key: str) -> float | None:
            values = daily.get(key, []) or []
            if i >= len(values) or values[i] is None:
                return None
            return float(values[i])
        days[str(day)] = {
            "precip_mm": pick("precipitation_sum"),
            "wind_kmh": pick("wind_speed_10m_max"),
            "gust_kmh": pick("wind_gusts_10m_max"),
        }
    return days


def fetch_open_meteo(county: dict[str, Any]) -> dict[str, Any]:
    params = {
        "latitude": county["lat"], "longitude": county["lon"],
        "daily": "precipitation_sum,wind_speed_10m_max,wind_gusts_10m_max",
        "forecast_days": 3, "timezone": "Asia/Taipei",
    }
    daily = get(OPEN_METEO, params=params).json().get("daily", {})
    return parse_open_meteo_daily(daily)


def _weighted_avg(pairs: list[tuple[float, float]]) -> float | None:
    valid = [(v, w) for v, w in pairs if v is not None and math.isfinite(v)]
    if not valid:
        return None
    total_w = sum(w for _, w in valid)
    return round(sum(v * w for v, w in valid) / total_w, 1) if total_w > 0 else None


def parse_ensemble_daily(daily: dict[str, Any]) -> dict[str, Any]:
    days: dict[str, Any] = {}
    times = daily.get("time", []) or []
    for i, day in enumerate(times):
        def pick_raw(key: str) -> float | None:
            values = daily.get(key, []) or []
            if i >= len(values) or values[i] is None:
                return None
            try:
                return float(values[i])
            except (TypeError, ValueError):
                return None

        precip_pairs: list[tuple[float, float]] = []
        wind_pairs: list[tuple[float, float]] = []
        gust_pairs: list[tuple[float, float]] = []
        per_model: dict[str, dict[str, float | None]] = {}

        for model_id, weight, label in ENSEMBLE_MODELS:
            pv = pick_raw(f"precipitation_sum_{model_id}")
            wv = pick_raw(f"wind_speed_10m_max_{model_id}")
            gv = pick_raw(f"wind_gusts_10m_max_{model_id}")
            if pv is not None:
                precip_pairs.append((pv, weight))
            if wv is not None:
                wind_pairs.append((wv, weight))
            if gv is not None:
                gust_pairs.append((gv, weight))
            if pv is not None or wv is not None or gv is not None:
                per_model[label] = {
                    "p": round(pv, 1) if pv is not None else None,
                    "w": round(wv, 1) if wv is not None else None,
                    "g": round(gv, 1) if gv is not None else None,
                }

        # Fallback to unsuffixed keys (single best_match)
        if not per_model:
            pv = pick_raw("precipitation_sum")
            wv = pick_raw("wind_speed_10m_max")
            gv = pick_raw("wind_gusts_10m_max")
            if pv is not None or wv is not None or gv is not None:
                days[str(day)] = {
                    "precip_mm": round(pv, 1) if pv is not None else None,
                    "wind_kmh": round(wv, 1) if wv is not None else None,
                    "gust_kmh": round(gv, 1) if gv is not None else None,
                    "models_used": ["best_match"],
                }
            continue

        entry: dict[str, Any] = {
            "precip_mm": _weighted_avg(precip_pairs),
            "wind_kmh": _weighted_avg(wind_pairs),
            "gust_kmh": _weighted_avg(gust_pairs),
            "models_used": list(per_model.keys()),
            "models": per_model,
        }
        if len(precip_pairs) >= 2:
            vals = [v for v, _ in precip_pairs]
            entry["precip_range"] = [round(min(vals), 1), round(max(vals), 1)]
        if len(wind_pairs) >= 2:
            vals = [v for v, _ in wind_pairs]
            entry["wind_range"] = [round(min(vals), 1), round(max(vals), 1)]
        if len(gust_pairs) >= 2:
            vals = [v for v, _ in gust_pairs]
            entry["gust_range"] = [round(min(vals), 1), round(max(vals), 1)]
        days[str(day)] = entry
    return days


def fetch_open_meteo_batch(counties: list[dict[str, Any]]) -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Fetch 4-model ensemble daily forecast for all counties in one Open-Meteo call."""
    base_params = {
        "latitude": ",".join(str(c["lat"]) for c in counties),
        "longitude": ",".join(str(c["lon"]) for c in counties),
        "daily": "precipitation_sum,wind_speed_10m_max,wind_gusts_10m_max",
        "forecast_days": 3,
        "timezone": "Asia/Taipei",
        "cell_selection": "nearest",
    }
    errors: list[str] = []
    payload = None
    try:
        ens_params = {**base_params, "models": ",".join(m[0] for m in ENSEMBLE_MODELS)}
        payload = get(OPEN_METEO, params=ens_params).json()
    except Exception as exc:
        errors.append(f"ensemble-fallback: {exc}")
        try:
            payload = get(OPEN_METEO, params=base_params).json()
            errors.clear()
        except Exception as exc2:
            return {}, [f"batch: {exc2}"]

    rows = payload if isinstance(payload, list) else [payload]
    out: dict[str, dict[str, Any]] = {}
    for i, county in enumerate(counties):
        row = rows[i] if i < len(rows) else {}
        parsed = parse_ensemble_daily(row.get("daily", {}) if isinstance(row, dict) else {})
        if parsed:
            out[county["name"]] = parsed
        else:
            errors.append(f"{county['name']}: no daily weather")
    return out, errors


def _safe_float(value: Any, min_val: float = -0.001, max_val: float = 5000.0) -> float | None:
    try:
        fv = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(fv) or fv < min_val or fv > max_val:
        return None
    return fv


def fetch_cwa_hazards() -> tuple[dict[str, list[dict[str, str]]], str | None]:
    """Fetch active CWA weather warnings (W-C0033-001) keyed by county name."""
    raw = get(CWA_HAZARDS_URL).json()
    root = raw.get("cwaopendata", {})
    sent = root.get("sent")
    locs = (root.get("dataset") or {}).get("location") or []
    if isinstance(locs, dict):
        locs = [locs]
    valid_names = {c["name"] for c in COUNTIES}
    out: dict[str, list[dict[str, str]]] = {}
    for loc in locs:
        if not isinstance(loc, dict):
            continue
        county = normalize_county(str(loc.get("locationName") or ""))
        if county not in valid_names:
            continue
        hc = loc.get("hazardConditions")
        if not isinstance(hc, dict):
            continue
        hz_list = hc.get("hazards")
        if not hz_list:
            continue
        if isinstance(hz_list, dict):
            hz_list = [hz_list]
        items: list[dict[str, str]] = []
        seen: set[str] = set()
        for hz in hz_list:
            if not isinstance(hz, dict):
                continue
            info = hz.get("info") or {}
            phen = str(info.get("phenomena") or "").strip()
            sig = str(info.get("significance") or "").strip()
            label = f"{phen}{sig}"
            if not label or label in seen:
                continue
            seen.add(label)
            vt = hz.get("validTime") or {}
            items.append({
                "label": label,
                "phenomena": phen,
                "significance": sig,
                "end_time": str(vt.get("endTime") or ""),
            })
        if items:
            out[county] = items
    return out, sent


def fetch_cwa_observations() -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Aggregate live per-county peak wind/gust (O-A0003-001) and rainfall (O-A0002-001)."""
    valid_names = {c["name"] for c in COUNTIES}
    obs: dict[str, dict[str, Any]] = {}
    errors: list[str] = []

    try:
        o3 = get(CWA_WX_OBS_URL).json()
        stations = ((o3.get("cwaopendata") or {}).get("dataset") or {}).get("Station") or []
        if isinstance(stations, dict):
            stations = [stations]
        # Prefer populated-elevation stations (<= 1200 m) to avoid alpine-peak wind skew.
        plain_best: dict[str, tuple[float, dict[str, Any]]] = {}
        any_best: dict[str, tuple[float, dict[str, Any]]] = {}
        for st in stations:
            if not isinstance(st, dict):
                continue
            geo = st.get("GeoInfo") or {}
            county = normalize_county(str(geo.get("CountyName") or ""))
            if county not in valid_names:
                continue
            alt = _safe_float(geo.get("StationAltitude"), -100.0, 5000.0)
            we = st.get("WeatherElement") or {}
            wind_ms = _safe_float(we.get("WindSpeed"), 0.0, 120.0)
            max10_ms = _safe_float((we.get("Max10MinAverage") or {}).get("WindSpeed"), 0.0, 120.0)
            gust_ms = _safe_float((we.get("GustInfo") or {}).get("PeakGustSpeed"), 0.0, 150.0)
            temp_c = _safe_float(we.get("AirTemperature"), -20.0, 50.0)
            metric = gust_ms if gust_ms is not None else (max10_ms if max10_ms is not None else wind_ms)
            if metric is None:
                continue
            rec = {
                "wind_station": str(st.get("StationName") or ""),
                "wind_kmh": round((max10_ms if max10_ms is not None else wind_ms) * 3.6, 1) if (max10_ms is not None or wind_ms is not None) else None,
                "gust_kmh": round(gust_ms * 3.6, 1) if gust_ms is not None else None,
                "temp_c": round(temp_c, 1) if temp_c is not None else None,
                "obs_time": str((st.get("ObsTime") or {}).get("DateTime") or ""),
            }
            if county not in any_best or metric > any_best[county][0]:
                any_best[county] = (metric, rec)
            if (alt is None or alt <= 1200.0) and (county not in plain_best or metric > plain_best[county][0]):
                plain_best[county] = (metric, rec)
        for county in valid_names:
            chosen = plain_best.get(county) or any_best.get(county)
            if chosen:
                obs.setdefault(county, {}).update(chosen[1])
    except Exception as exc:
        errors.append(f"O-A0003: {exc}")

    try:
        o2 = get(CWA_RAIN_OBS_URL).json()
        stations = ((o2.get("cwaopendata") or {}).get("dataset") or {}).get("Station") or []
        if isinstance(stations, dict):
            stations = [stations]
        rain_best: dict[str, tuple[float, float, dict[str, Any]]] = {}
        for st in stations:
            if not isinstance(st, dict):
                continue
            geo = st.get("GeoInfo") or {}
            county = normalize_county(str(geo.get("CountyName") or ""))
            if county not in valid_names:
                continue
            re_el = st.get("RainfallElement") or {}
            r1 = _safe_float((re_el.get("Past1hr") or {}).get("Precipitation"), 0.0, 1000.0)
            r24 = _safe_float((re_el.get("Past24hr") or {}).get("Precipitation"), 0.0, 3000.0)
            if r1 is None and r24 is None:
                continue
            key = (r1 or 0.0, r24 or 0.0)
            cur = rain_best.get(county)
            if cur is None or key > (cur[0], cur[1]):
                rain_best[county] = (key[0], key[1], {
                    "rain_station": str(st.get("StationName") or ""),
                    "rain_1h_mm": round(r1, 1) if r1 is not None else None,
                    "rain_24h_mm": round(r24, 1) if r24 is not None else None,
                    "rain_time": str((st.get("ObsTime") or {}).get("DateTime") or ""),
                })
        for county, (_, _, rec) in rain_best.items():
            obs.setdefault(county, {}).update(rec)
    except Exception as exc:
        errors.append(f"O-A0002: {exc}")

    return obs, errors


def risk_score(county: dict[str, Any], wx: dict[str, Any], distance_km: float | None) -> tuple[int, list[str]]:
    precip = wx.get("precip_mm") or 0.0
    wind_ms = (wx.get("wind_kmh") or 0.0) / 3.6
    gust_ms = (wx.get("gust_kmh") or 0.0) / 3.6
    score = 0.0
    reasons: list[str] = []

    if gust_ms >= 24.5:
        score += 55; reasons.append("陣風接近／達10級門檻")
    elif gust_ms >= 20.8:
        score += 40; reasons.append("陣風達強風區間")
    elif gust_ms >= 17.2:
        score += 24; reasons.append("陣風明顯增強")

    if wind_ms >= 13.9:
        score += 45; reasons.append("平均風接近／達7級門檻")
    elif wind_ms >= 10.8:
        score += 24; reasons.append("平均風偏強")

    rain_threshold = float(county["rain"])
    mountain_threshold = county.get("mountain_rain")
    if precip >= rain_threshold:
        score += 55; reasons.append(f"24h雨量接近／達{int(rain_threshold)}mm參考值")
    elif precip >= rain_threshold * 0.75:
        score += 35; reasons.append("24h雨量達雨量基準約75%")
    elif precip >= rain_threshold * 0.5:
        score += 16; reasons.append("24h雨量達雨量基準約50%")
    elif mountain_threshold and precip >= mountain_threshold * 0.75:
        score += 18; reasons.append("山區雨量風險需留意")

    if distance_km is not None:
        if distance_km <= 150:
            score += 25; reasons.append("預報中心路徑非常接近")
        elif distance_km <= 300:
            score += 18; reasons.append("預報中心路徑接近")
        elif distance_km <= 500:
            score += 10; reasons.append("可能受外圍環流影響")

    return int(round(max(0, min(100, score)))), reasons


def risk_level(score: int) -> str:
    if score >= 75:
        return "高"
    if score >= 55:
        return "中高"
    if score >= 30:
        return "觀察"
    return "低"


def official_is_closed(status: str) -> bool:
    s = re.sub(r"\s+", "", status or "")
    if not s:
        return False
    cleaned = re.sub(r"尚未達停止上班(?:及上課|上課)?(?:標準)?", "", s)
    cleaned = re.sub(r"未達停止上班(?:及上課|上課)?(?:標準)?", "", cleaned)
    return (
        "停止上班" in cleaned
        or "停止上課" in cleaned
        or "已達停止上班" in cleaned
        or "已達停止上課" in cleaned
    )


def build(existing: dict[str, Any] | None = None) -> dict[str, Any]:
    generated = now_taipei()
    target_date = (generated.date() + timedelta(days=1)).isoformat()
    typhoon_error = None
    dgpa_error = None
    prev = existing if isinstance(existing, dict) else {}

    cached_wx: dict[str, dict[str, Any]] = {}
    if prev.get("target_date") == target_date:
        for item in prev.get("predictions", []) or []:
            if isinstance(item, dict) and item.get("county") and isinstance(item.get("weather"), dict) and item["weather"]:
                cached_wx[str(item["county"])] = item["weather"]

    try:
        typhoons, jma_updated = fetch_typhoons()
    except Exception as exc:
        typhoons, jma_updated = prev.get("typhoons", []) or [], prev.get("jma_updated_at")
        typhoon_error = str(exc)

    try:
        dgpa = fetch_dgpa()
    except Exception as exc:
        dgpa = {"fetch_ok": False, "updated_text": "", "no_notice": False, "rows": {}, "source_url": DGPA_URL}
        dgpa_error = str(exc)

    batch_weather, weather_errors = fetch_open_meteo_batch(COUNTIES)
    any_fresh_weather = False
    predictions = []
    for county in COUNTIES:
        wx = batch_weather.get(county["name"], {}).get(target_date, {})
        if wx:
            any_fresh_weather = True
        else:
            fallback = cached_wx.get(county["name"], {})
            if fallback:
                wx = fallback
            elif not any(e.startswith("batch:") or e.startswith(f"{county['name']}:") for e in weather_errors):
                weather_errors.append(f"{county['name']}: missing {target_date}")
        distance = typhoon_distance_for_date(county, typhoons, target_date)
        score, reasons = risk_score(county, wx, distance)
        status = dgpa.get("rows", {}).get(county["name"], "")
        if official_is_closed(status):
            score = 100
            reasons = ["人事行政總處已公告停班或停課"] + reasons
        compact_wx = {
            k: wx[k] for k in ("precip_mm", "wind_kmh", "gust_kmh", "models_used", "precip_range", "wind_range", "gust_range")
            if k in wx
        } if isinstance(wx, dict) else {}
        predictions.append({
            "county": county["name"], "lat": county["lat"], "lon": county["lon"],
            "score": score, "level": risk_level(score), "predicted": score >= 55,
            "official_status": status, "weather": compact_wx,
            "closest_track_km": round(distance, 1) if distance is not None else None,
            "rain_reference_mm": county["rain"],
            "mountain_rain_reference_mm": county.get("mountain_rain"),
            "reasons": reasons[:4],
        })

    predictions.sort(key=lambda x: (-x["score"], x["county"]))
    official_rows = [{"county": c["name"], "status": dgpa.get("rows", {}).get(c["name"], "")} for c in COUNTIES]
    payload: dict[str, Any] = {
        "schema": max(int(prev.get("schema", 1)), 5),
        "generated_at": iso(generated),
        "weather_updated_at": iso(generated) if any_fresh_weather and not weather_errors else prev.get("weather_updated_at"),
        "target_date": target_date,
        "typhoons": typhoons,
        "jma_updated_at": jma_updated,
        "official_closures": {
            "fetch_ok": bool(dgpa.get("fetch_ok")),
            "updated_text": dgpa.get("updated_text", ""),
            "no_notice": bool(dgpa.get("no_notice")),
            "rows": official_rows,
        },
        "predictions": predictions,
        "sources": {
            "cwa_typhoon": CWA_TYPHOON_URL,
            "cwa_route": CWA_ROUTE_URL,
            "jma_xml": JMA_FEED,
            "dgpa": DGPA_URL,
            "open_meteo": "https://open-meteo.com/",
            "dgpa_rules": "https://www.dgpa.gov.tw/information?pid=12961&uid=84",
        },
        "health": {
            "typhoon_error": typhoon_error,
            "dgpa_error": dgpa_error,
            "weather_error_count": len(weather_errors),
            "weather_errors": weather_errors[:5],
        },
        "disclaimer": "官方停班停課以行政院人事行政總處及各地方政府公告為準；推估指數僅依公開風雨預報、法規參考門檻與颱風距離產生，不代表政府決策或統計機率。",
    }
    if isinstance(prev.get("holiday_outlook"), dict):
        payload["holiday_outlook"] = prev["holiday_outlook"]
    if prev.get("typhoon_updated_at"):
        payload["typhoon_updated_at"] = prev["typhoon_updated_at"]
    if prev.get("typhoon_source"):
        payload["typhoon_source"] = prev["typhoon_source"]
    for keep_key in ("hazards", "hazards_updated_at", "observations", "observations_updated_at"):
        if keep_key in prev:
            payload[keep_key] = prev[keep_key]
    return payload


def main() -> None:
    out = Path(os.environ.get("OUTPUT_PATH", "data/typhoon-dashboard.json"))
    existing = None
    if out.exists():
        try:
            existing = json.loads(out.read_text(encoding="utf-8"))
        except Exception:
            existing = None
    payload = build(existing)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {out} at {payload['generated_at']} (target={payload['target_date']}, wx_errors={payload['health']['weather_error_count']})")


if __name__ == "__main__":
    main()
