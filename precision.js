'use strict';

// High-accuracy multi-source fusion engine:
// 1. CWA O-A0058-006 transparent 6-radar composite (~185m) + 850 hPa upwind advection
// 2. CWA O-A0002-001 1,297 automatic 10-min rain gauges (ground truth & virga suppression)
// 3. CWA W-C0033-001 active county weather warnings/advisories
// 4. Open-Meteo 4-model weighted ensemble (JMA-MSM 5km, ECMWF 9km, ICON 11km, GFS)
(() => {
  const P_DIRS = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
  const P_BEARINGS = [0, 45, 90, 135, 180, 225, 270, 315];
  const WET_SLOTS = 2;
  const DRY_SLOTS = 3;
  const ENSEMBLE = [
    { id: 'jma_msm', label: 'JMA-MSM', detail: '5 km 區域', weight: 0.38 },
    { id: 'ecmwf_ifs', label: 'ECMWF IFS', detail: '9 km 全球', weight: 0.30 },
    { id: 'icon_seamless', label: 'ICON', detail: '11 km 全球', weight: 0.18 },
    { id: 'gfs_seamless', label: 'GFS', detail: '13–25 km', weight: 0.14 }
  ];
  const WIND_WEIGHTS = [
    { id: 'jma_msm', weight: 0.45 },
    { id: 'icon_seamless', weight: 0.30 },
    { id: 'gfs_seamless', weight: 0.25 }
  ];

  const pClamp = (v, min, max) => Math.min(max, Math.max(min, v));
  let forecastSeq = 0;
  let activeController = null;
  let lastSamples = [];
  let lastRadarObj = null;

  function km(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r;
    const dLon = (lon2 - lon1) * r;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    return 12742 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function isInJmaMsm(lat, lon) {
    return lat >= 22.4 && lat <= 47.6 && lon >= 120.0 && lon <= 150.0;
  }

  function buildSamples() {
    const list = [{
      id: 'center',
      direction: '中心',
      bearing: null,
      ring: 0,
      distance: 0,
      lat: state.pos.latitude,
      lon: state.pos.longitude
    }];
    [0.5, 1].forEach(ring => P_BEARINGS.forEach((bearing, i) => {
      const distance = Math.max(0.5, state.radius * ring);
      list.push({
        id: `${ring}-${bearing}`,
        direction: P_DIRS[i],
        bearing,
        ring,
        distance,
        ...dest(state.pos.latitude, state.pos.longitude, bearing, distance)
      });
    }));
    return list;
  }

  const mmAt = (series, i) => +(series?.precipitation?.[i] || 0);

  function slotIndex(series, now) {
    const i = series.time.findIndex(t => t > now);
    return i < 0 ? series.time.length - 1 : Math.max(0, i - 1);
  }

  function sustained(series, i) {
    if (i < 0 || mmAt(series, i) < state.threshold) return false;
    const values = [0, 1, 2].map(o => mmAt(series, i + o));
    return values.filter(v => v >= state.threshold).length >= WET_SLOTS ||
      Math.max(...values, 0) >= Math.max(0.5, state.threshold * 3);
  }

  function wetStart(series, start) {
    for (let i = start; i < series.time.length; i += 1) {
      if (sustained(series, i)) return i;
    }
    return -1;
  }

  function dryStart(series, start) {
    const dryThreshold = Math.max(0.02, state.threshold * 0.6);
    for (let i = start + 1; i <= series.time.length - DRY_SLOTS; i += 1) {
      let dry = true;
      for (let o = 0; o < DRY_SLOTS; o += 1) {
        if (mmAt(series, i + o) >= dryThreshold) {
          dry = false;
          break;
        }
      }
      if (dry) return i;
    }
    return -1;
  }

  function parseEnsembleCenter(raw, nowSec) {
    const m15 = raw?.minutely_15 || {};
    const times = m15.time || [];
    const hourly = raw?.hourly || {};
    const hTimes = hourly.time || [];
    if (!times.length) return null;

    const curIdx = slotIndex({ time: times }, nowSec);
    const precipitation = [];
    const minArr = [];
    const maxArr = [];
    const agreeArr = [];
    const totalArr = [];

    for (let i = 0; i < times.length; i += 1) {
      let sum = 0;
      let wSum = 0;
      const vals = [];
      for (const m of ENSEMBLE) {
        const arr = m15[`precipitation_${m.id}`];
        const v = arr ? arr[i] : null;
        if (typeof v === 'number' && Number.isFinite(v)) {
          sum += v * m.weight;
          wSum += m.weight;
          vals.push(v);
        }
      }
      if (!vals.length) {
        const fallback = m15.precipitation?.[i];
        const fv = typeof fallback === 'number' && Number.isFinite(fallback) ? fallback : 0;
        precipitation.push(fv);
        minArr.push(fv);
        maxArr.push(fv);
        agreeArr.push(fv >= state.threshold ? 1 : 0);
        totalArr.push(1);
      } else {
        precipitation.push(sum / wSum);
        minArr.push(Math.min(...vals));
        maxArr.push(Math.max(...vals));
        agreeArr.push(vals.filter(v => v >= state.threshold).length);
        totalArr.push(vals.length);
      }
    }

    // Per-model 3-hour summary (12 x 15-min slots from curIdx)
    const modelStats = ENSEMBLE.map(m => {
      const arr = m15[`precipitation_${m.id}`];
      if (!Array.isArray(arr)) return { ...m, available: false };
      let total3h = 0;
      let peak = 0;
      let validCount = 0;
      let firstWet = null;
      for (let i = curIdx; i < Math.min(times.length, curIdx + 12); i += 1) {
        const v = arr[i];
        if (typeof v === 'number' && Number.isFinite(v)) {
          validCount += 1;
          total3h += v;
          if (v > peak) peak = v;
          if (firstWet === null && v >= state.threshold) firstWet = times[i];
        }
      }
      if (!validCount) return { ...m, available: false };
      return {
        ...m,
        available: true,
        total3h,
        peak,
        firstWet,
        willRain: peak >= state.threshold
      };
    });

    // Blended hourly precipitation probability across models that report it
    const probSeries = hTimes.map((_, i) => {
      let sum = 0;
      let wSum = 0;
      for (const m of ENSEMBLE) {
        const v = hourly[`precipitation_probability_${m.id}`]?.[i];
        if (typeof v === 'number' && Number.isFinite(v)) {
          sum += v * m.weight;
          wSum += m.weight;
        }
      }
      if (wSum > 0) return Math.round(sum / wSum);
      const fb = hourly.precipitation_probability?.[i];
      return typeof fb === 'number' && Number.isFinite(fb) ? Math.round(fb) : null;
    });

    // Circular vector average of 850 hPa steering wind (nearest hour)
    let hIdx = hTimes.findIndex(t => t > nowSec);
    if (hIdx < 0) hIdx = Math.max(0, hTimes.length - 1);
    else hIdx = Math.max(0, hIdx - 1);

    let uSum = 0;
    let vSum = 0;
    let windW = 0;
    let windSource = '850 hPa';
    for (const wm of WIND_WEIGHTS) {
      const spd = hourly[`wind_speed_850hPa_${wm.id}`]?.[hIdx];
      const dir = hourly[`wind_direction_850hPa_${wm.id}`]?.[hIdx];
      if (typeof spd === 'number' && typeof dir === 'number' && Number.isFinite(spd) && Number.isFinite(dir)) {
        const rad = dir * Math.PI / 180;
        uSum += (-spd * Math.sin(rad)) * wm.weight;
        vSum += (-spd * Math.cos(rad)) * wm.weight;
        windW += wm.weight;
      }
    }
    let steeringWind = null;
    if (windW > 0) {
      const u = uSum / windW;
      const v = vSum / windW;
      steeringWind = {
        speedKmh: Math.hypot(u, v),
        dirFromDeg: (Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360,
        source: windSource
      };
    } else if (typeof raw?.current?.wind_speed_10m === 'number' && typeof raw?.current?.wind_direction_10m === 'number') {
      steeringWind = {
        speedKmh: raw.current.wind_speed_10m,
        dirFromDeg: raw.current.wind_direction_10m,
        source: '10 m 地面風'
      };
    }

    const rh = raw?.current?.relative_humidity_2m ??
      hourly.relative_humidity_2m_jma_msm?.[hIdx] ??
      hourly.relative_humidity_2m_ecmwf_ifs?.[hIdx] ??
      hourly.relative_humidity_2m?.[hIdx] ??
      null;

    return {
      syntheticData: {
        latitude: raw.latitude,
        longitude: raw.longitude,
        minutely_15: {
          time: times,
          precipitation,
          _ensemble: { min: minArr, max: maxArr, agree: agreeArr, total: totalArr }
        },
        hourly: {
          time: hTimes,
          precipitation_probability: probSeries
        }
      },
      modelStats,
      steeringWind,
      rh: typeof rh === 'number' && Number.isFinite(rh) ? Math.round(rh) : null,
      agreeArr,
      totalArr,
      curIdx
    };
  }

  analyze = function precisionAnalyze(data, meta) {
    const series = data?.minutely_15;
    if (!series?.time?.length) {
      return {
        ...meta, current: false, currentIndex: -1, currentMm: 0, nextIndex: -1, next: null, minutes: null, mm: 0,
        stop: null, stopMinutes: null, probability: null, gridOffsetKm: null, radarDbz: 0, radarMm15: 0, data
      };
    }
    const now = Date.now() / 1000;
    const currentIndex = slotIndex(series, now);
    const currentMm = mmAt(series, currentIndex);
    const current = currentMm >= state.threshold;
    const nextIndex = current ? currentIndex : wetStart(series, currentIndex);
    const next = nextIndex >= 0 ? series.time[nextIndex] : null;
    const dryIndex = current ? dryStart(series, currentIndex) : -1;
    const stop = dryIndex >= 0 ? series.time[dryIndex] : null;
    const target = current ? series.time[currentIndex] : (next || series.time[currentIndex]);
    return {
      ...meta,
      current,
      currentIndex,
      currentMm,
      currentTime: series.time[currentIndex],
      nextIndex,
      next,
      minutes: next ? Math.max(0, Math.round((next * 1000 - Date.now()) / 60000)) : null,
      mm: nextIndex >= 0 ? mmAt(series, nextIndex) : 0,
      stop,
      stopMinutes: stop ? Math.max(0, Math.round((stop * 1000 - Date.now()) / 60000)) : null,
      probability: nearestProbability(data.hourly, target),
      gridOffsetKm: Number.isFinite(data.latitude) ? km(meta.lat, meta.lon, data.latitude, data.longitude) : null,
      radarDbz: 0,
      radarMm15: 0,
      data
    };
  };

  function trend(all, centerTime) {
    const found = [];
    P_DIRS.forEach((direction, idx) => {
      const inner = all.find(x => x.direction === direction && x.ring === 0.5);
      const outer = all.find(x => x.direction === direction && x.ring === 1);
      if (!inner || !outer) return;
      const outerTime = outer.current ? outer.currentTime : outer.next;
      const innerTime = inner.current ? inner.currentTime : inner.next;
      if (!outerTime || !innerTime) return;
      const dt = innerTime - outerTime;
      if (dt < 300 || dt > 7200) return;
      const speed = (outer.distance - inner.distance) / (dt / 3600);
      if (speed < 1 || speed > 100) return;
      const projected = innerTime + inner.distance / speed * 3600;
      const difference = centerTime ? Math.abs(projected - centerTime) / 60 : 0;
      if (centerTime && difference > 45) return;
      found.push({
        direction,
        bearing: P_BEARINGS[idx],
        inner,
        outer,
        projected,
        speed,
        score: 60 - difference + Math.max(inner.probability || 0, outer.probability || 0) * 0.2
      });
    });
    return found.sort((a, b) => b.score - a.score)[0] || null;
  }

  function uniqueGridCells(all) {
    const set = new Set();
    all.forEach(x => {
      if (Number.isFinite(x.data?.latitude) && Number.isFinite(x.data?.longitude)) {
        set.add(`${x.data.latitude.toFixed(3)},${x.data.longitude.toFixed(3)}`);
      }
    });
    return set.size;
  }

  function confidenceText(score) {
    const s = Math.round(pClamp(score, 15, 96));
    return s >= 78 ? `高 ${s}%` : s >= 55 ? `中 ${s}%` : `低 ${s}%`;
  }

  function ringLabel(sample) {
    if (sample.ring === 0) return '中心點';
    const dist = Number.isInteger(sample.distance) ? sample.distance : sample.distance.toFixed(1);
    return sample.ring === 0.5 ? `${sample.direction}・內圈 ${dist} km` : `${sample.direction}・外圈 ${dist} km`;
  }

  function showSampleDetail(sampleId) {
    const detailEl = $('sampleDetail');
    const sample = lastSamples.find(x => x.id === sampleId) || lastSamples[0];
    if (!sample || !detailEl) return;
    state.selectedSampleId = sample.id;
    $('samples').querySelectorAll('.sample').forEach(btn => {
      const isSelected = btn.dataset.id === sample.id;
      btn.classList.toggle('selected', isSelected);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    });

    const parts = [];
    if (sample.radarDbz >= 10) {
      parts.push(`實況雷達 <strong>${sample.radarDbz} dBZ</strong>（約 ${sample.radarMm15.toFixed(2)} mm／15 分鐘）`);
    }
    if (sample.current) {
      parts.push(`模式預報降雨中（${sample.currentMm.toFixed(2)} mm${sample.stop ? `，約 ${clock(sample.stop)} 轉乾` : ''}）`);
    } else if (sample.next) {
      parts.push(`模式約 ${clock(sample.next)} 有雨（${sample.mm.toFixed(2)} mm）`);
    } else {
      parts.push(`模式無明顯降雨（現況 ${sample.currentMm ? sample.currentMm.toFixed(2) : '0.00'} mm）`);
    }
    if (sample.probability != null) parts.push(`降雨機率 ${sample.probability}%`);
    if (sample.gridOffsetKm != null) parts.push(`格點偏移 ${sample.gridOffsetKm.toFixed(1)} km`);
    detailEl.innerHTML = `<strong>${escapeHtml(ringLabel(sample))}</strong>：${parts.join('・')}`;
  }

  function updateRadarVector(bearingDeg) {
    const vector = $('radarVector');
    if (!vector) return;
    if (Number.isFinite(bearingDeg)) {
      vector.classList.remove('hidden');
      vector.style.transform = `rotate(${bearingDeg}deg)`;
    } else {
      vector.classList.add('hidden');
    }
  }

  renderDots = function precisionDots(all, focus, activeDbz = 18) {
    lastSamples = all;
    const defaultId = (focus && focus.id) || state.selectedSampleId || 'center';
    $('samples').innerHTML = all.map(x => {
      const theta = (x.bearing || 0) * Math.PI / 180;
      const radius = x.ring === 0 ? 0 : x.ring === 0.5 ? 20 : 35;
      const left = 50 + Math.sin(theta) * radius;
      const top = 50 - Math.cos(theta) * radius;
      const radarWet = x.radarDbz >= activeDbz;
      const wet = x.current || x.next || radarWet;
      const urgent = x.current || x.radarDbz >= Math.max(24, activeDbz + 4) || focus?.id === x.id;
      const radarTag = x.radarDbz >= 10 ? `雷達 ${x.radarDbz} dBZ，` : '';
      let summary = '無明顯降雨';
      if (x.current) summary = `正在下雨${x.stop ? `，約 ${clock(x.stop)} 轉乾` : ''}`;
      else if (x.next) summary = `約 ${clock(x.next)} 出現降雨`;
      else if (radarWet) summary = '偵測到實況回波';
      const label = `${ringLabel(x)}：${radarTag}${summary}`;
      return `<button type="button" class="sample${wet ? ' wet' : ''}${urgent ? ' urgent' : ''}" data-id="${escapeHtml(x.id)}" style="left:${left}%;top:${top}%" aria-label="${escapeHtml(label)}" aria-pressed="false" title="${escapeHtml(label)}"></button>`;
    }).join('');

    $('samples').querySelectorAll('.sample').forEach(btn => {
      btn.addEventListener('click', () => showSampleDetail(btn.dataset.id));
    });
    showSampleDetail(all.some(x => x.id === defaultId) ? defaultId : 'center');
  };

  function renderWarnings(hazards, countyName) {
    const el = $('cwaWarningBanner');
    if (!el) return;
    if (!hazards?.length) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const isSevere = hazards.some(h => /豪雨|大雷雨|颱風|陸上警報/.test(h.label));
    el.className = `warning-banner${isSevere ? ' severe' : ''}`;
    const pills = hazards.map(h => {
      const end = h.endTime && window.CWA_LIVE ? window.CWA_LIVE.formatIsoClock(h.endTime) : '';
      return `<span class="warning-pill">${escapeHtml(h.label)}${end ? ` 至 ${end}` : ''}</span>`;
    }).join('');
    el.innerHTML = `<strong>中央氣象署特報（${escapeHtml(countyName || '')}）</strong>${pills}`;
  }

  function renderEvidence(gauges, modelStats, steeringWind, uniqueCells, fusionText, fusionTag) {
    const metaEl = $('evidenceMeta');
    const metaParts = [];
    if (steeringWind && window.CWA_LIVE) {
      metaParts.push(`${steeringWind.source}引導風：${window.CWA_LIVE.bearingToDir(steeringWind.dirFromDeg, true)} ${Math.round(steeringWind.speedKmh)} km/h`);
    }
    if (uniqueCells > 0) metaParts.push(`17 取樣點對應 ${uniqueCells} 個獨立格點`);
    if (metaEl && metaParts.length) metaEl.textContent = metaParts.join('・');

    const badgeEl = $('fusionBadge');
    if (badgeEl && fusionTag) badgeEl.textContent = fusionTag;

    const noteEl = $('fusionSummary');
    if (noteEl) {
      if (fusionText) {
        noteEl.classList.remove('hidden');
        noteEl.textContent = fusionText;
      } else {
        noteEl.classList.add('hidden');
      }
    }

    const gaugeEl = $('gaugeList');
    if (gaugeEl) {
      if (!gauges?.length) {
        const msg = state.pos && window.CWA_LIVE?.isInTaiwanRadar(state.pos.latitude, state.pos.longitude)
          ? '暫時無法取得 CWA 雨量站實測，改以雷達與 4 模式判定。'
          : '目前位置在台灣 CWA 雨量站範圍外，僅使用 4 模式系集。';
        gaugeEl.innerHTML = `<div class="evidence-empty">${msg}</div>`;
      } else {
        gaugeEl.innerHTML = gauges.map(g => {
          const isWet = g.p10 > 0 || g.p1h > 0;
          const t = window.CWA_LIVE?.formatIsoClock(g.obsTime) || '';
          return `<div class="gauge-row${g.p10 > 0 ? ' wet' : ''}">
            <div class="gauge-name">
              <strong>${escapeHtml(g.name)} <small style="display:inline;font-weight:500">(${g.distanceKm.toFixed(1)} km)</small></strong>
              <small>${escapeHtml(g.county)}${escapeHtml(g.town)}${t ? `・${t}` : ''}</small>
            </div>
            <div class="gauge-vals">
              <span class="${g.p10 > 0 ? 'wet' : ''}">10分<b>${g.p10.toFixed(1)}</b></span>
              <span class="${isWet && g.p1h > 0 ? 'wet' : ''}">1時<b>${g.p1h.toFixed(1)}</b></span>
              <span>24時<b>${g.p24.toFixed(1)}</b></span>
            </div>
          </div>`;
        }).join('');
      }
    }

    const modelEl = $('modelGrid');
    if (modelEl) {
      if (!modelStats?.length) {
        modelEl.innerHTML = '<div class="evidence-empty">暫無多模式資料。</div>';
      } else {
        modelEl.innerHTML = modelStats.map(m => {
          if (!m.available) {
            return `<div class="model-row">
              <div class="model-name"><strong>${escapeHtml(m.label)}</strong><small>${escapeHtml(m.detail)}</small></div>
              <span class="model-pill na">未涵蓋</span>
            </div>`;
          }
          const pillClass = m.peak >= Math.max(0.5, state.threshold * 3) ? 'heavy' : m.willRain ? 'wet' : '';
          const pillText = m.willRain ? (m.firstWet ? `${clock(m.firstWet)} 有雨` : '有雨') : '無雨';
          return `<div class="model-row">
            <div class="model-name"><strong>${escapeHtml(m.label)}</strong><small>${escapeHtml(m.detail)}・權重 ${Math.round(m.weight * 100)}%</small></div>
            <div class="model-right">
              <div class="model-mm">${m.total3h.toFixed(2)} mm<small>峰值 ${m.peak.toFixed(2)}</small></div>
              <span class="model-pill ${pillClass}">${pillText}</span>
            </div>
          </div>`;
        }).join('');
      }
    }
  }

  function updateRadarMetaLine(radar) {
    const line = $('radarMetaLine');
    const text = $('radarMetaText');
    if (!line || !text) return;
    if (!radar || !state.pos || !window.CWA_LIVE?.isInTaiwanRadar(state.pos.latitude, state.pos.longitude)) {
      line.classList.add('hidden');
      return;
    }
    const t = window.CWA_LIVE.formatIsoClock(radar.obsTime);
    text.textContent = `CWA 實況雷達${t ? ` ${t}` : ''}（6 座整合）`;
    line.classList.remove('hidden');
  }

  window.refreshRadarOverlay = () => {
    if (!state.pos || !window.CWA_LIVE) return;
    window.CWA_LIVE.renderRadarCanvas($('radarCanvas'), lastRadarObj, state.pos.latitude, state.pos.longitude, state.radius);
  };
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => window.refreshRadarOverlay(), 120);
  });

  saveBackgroundConfig = async function precisionSaveConfig() {
    // A restored last-known position is not a new fix: don't refresh its age.
    if (!state.pos || state.pos.cached) return;
    await dbSet('config', {
      latitude: state.pos.latitude,
      longitude: state.pos.longitude,
      accuracy: state.pos.accuracy || null,
      label: state.pos.label || '',
      fixedAt: state.pos.manual ? null : (state.pos.timestamp || Date.now()),
      radius: state.radius,
      threshold: state.threshold,
      lead: state.lead,
      updatedAt: Date.now()
    });
  };

  function updatePositionLine(center, countyName) {
    if (!state.pos) return;
    const grid = center?.gridOffsetKm != null ? `・格點偏移 ${center.gridOffsetKm.toFixed(1)} km` : '';
    const region = !state.pos.manual && countyName ? `${countyName}・` : '';
    if (state.pos.manual) {
      $('position').textContent = `${state.pos.label}（${state.pos.latitude.toFixed(4)}, ${state.pos.longitude.toFixed(4)}・手動座標${grid}）`;
    } else if (state.pos.cached) {
      const mins = Math.max(0, Math.round((Date.now() - state.pos.timestamp) / 60000));
      const age = mins < 60 ? `${mins} 分鐘前` : `${Math.round(mins / 60)} 小時前`;
      $('position').textContent = `${region}上次 GPS 位置（${age}）${state.pos.latitude.toFixed(4)}, ${state.pos.longitude.toFixed(4)}・正在重新定位${grid}`;
    } else {
      $('position').textContent = `${region}${state.pos.latitude.toFixed(4)}, ${state.pos.longitude.toFixed(4)}（定位精度約 ${state.pos.accuracy} m${grid}）`;
    }
  }

  // fetch + JSON with its own timeout; a parent abort (newer request) propagates as AbortError.
  async function fetchJson(url, signal, ms, label) {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, ms);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`${label}回應 ${res.status}`);
      return await res.json();
    } catch (error) {
      if (timedOut && !signal?.aborted) throw new Error(`${label}連線逾時`);
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async function fetchEnsembleCenter(lat, lon, signal) {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', lat.toFixed(5));
    url.searchParams.set('longitude', lon.toFixed(5));
    url.searchParams.set('minutely_15', 'precipitation');
    url.searchParams.set('hourly', 'precipitation_probability,wind_speed_850hPa,wind_direction_850hPa,relative_humidity_2m');
    url.searchParams.set('current', 'precipitation,rain,weather_code,relative_humidity_2m,wind_speed_10m,wind_direction_10m');
    url.searchParams.set('models', ENSEMBLE.map(m => m.id).join(','));
    url.searchParams.set('forecast_minutely_15', '24');
    url.searchParams.set('past_minutely_15', '1');
    url.searchParams.set('forecast_hours', '8');
    url.searchParams.set('timeformat', 'unixtime');
    url.searchParams.set('timezone', 'auto');
    url.searchParams.set('cell_selection', 'nearest');

    return fetchJson(url, signal, 12000, '系集預報');
  }

  async function fetchGridSamples(samples, signal) {
    const useJma = samples.every(p => isInJmaMsm(p.lat, p.lon));
    const buildUrl = model => {
      const url = new URL('https://api.open-meteo.com/v1/forecast');
      url.searchParams.set('latitude', samples.map(p => p.lat.toFixed(5)).join(','));
      url.searchParams.set('longitude', samples.map(p => p.lon.toFixed(5)).join(','));
      url.searchParams.set('minutely_15', 'precipitation');
      url.searchParams.set('hourly', 'precipitation_probability');
      if (model) url.searchParams.set('models', model);
      url.searchParams.set('forecast_minutely_15', '24');
      url.searchParams.set('past_minutely_15', '1');
      url.searchParams.set('forecast_hours', '8');
      url.searchParams.set('timeformat', 'unixtime');
      url.searchParams.set('timezone', 'auto');
      url.searchParams.set('cell_selection', 'nearest');
      return url;
    };

    if (useJma) {
      try {
        const raw = await fetchJson(buildUrl('jma_msm'), signal, 9000, '格點預報');
        const arr = Array.isArray(raw) ? raw : [raw];
        if (arr.length === samples.length && arr[0]?.minutely_15?.precipitation?.some(v => v !== null)) {
          return arr;
        }
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }

    const raw = await fetchJson(buildUrl(null), signal, 12000, '氣象服務');
    const arr = Array.isArray(raw) ? raw : [raw];
    if (arr.length !== samples.length) throw new Error('氣象取樣資料不完整');
    return arr;
  }

  function withSoftTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise(resolve => setTimeout(() => resolve(null), ms))
    ]);
  }

  let lastBundle = null;

  function bundleKey() {
    if (!state.pos) return '';
    return `${state.pos.latitude.toFixed(5)},${state.pos.longitude.toFixed(5)},${state.radius}`;
  }

  async function fetchBundle(signal) {
    const { latitude: lat, longitude: lon } = state.pos;
    const key = bundleKey();
    const samples = buildSamples();
    const inTaiwan = Boolean(window.CWA_LIVE?.isInTaiwanRadar(lat, lon));
    let gridError = null;

    const ensPromise = fetchEnsembleCenter(lat, lon, signal).catch(e => {
      if (signal.aborted) throw e;
      return null;
    });
    const gridPromise = fetchGridSamples(samples, signal).catch(e => {
      if (signal.aborted) throw e;
      gridError = e;
      return null;
    });
    const radarPromise = inTaiwan ? withSoftTimeout(window.CWA_LIVE.fetchRadar().catch(() => null), 6000) : Promise.resolve(null);
    const gaugePromise = inTaiwan ? withSoftTimeout(window.CWA_LIVE.fetchNearestGauges(lat, lon, 3).catch(() => ({ gauges: [], countyName: null })), 6000) : Promise.resolve({ gauges: [], countyName: null });

    const [ensRaw, gridSets, radarObj, gaugeResult] = await Promise.all([ensPromise, gridPromise, radarPromise, gaugePromise]);
    if (signal.aborted) throw new DOMException('superseded', 'AbortError');
    if (!ensRaw && !gridSets) throw gridError || new Error('氣象服務暫時無法連線');

    const countyName = state.pos.manual ? state.pos.label : gaugeResult?.countyName;
    const hazards = inTaiwan && countyName
      ? await withSoftTimeout(window.CWA_LIVE.fetchHazardsForCounty(countyName).catch(() => []), 3000) || []
      : [];
    if (signal.aborted) throw new DOMException('superseded', 'AbortError');

    return { key, lat, lon, samples, inTaiwan, ensRaw, gridSets, gridError, radarObj, gaugeResult, countyName, hazards, fetchedAt: Date.now() };
  }

  // Everything below works on already-fetched data, so threshold / lead changes can re-run it offline.
  async function evaluate(bundle, silent = false) {
    const { lat, lon, samples, ensRaw, gridSets, gridError, radarObj, gaugeResult, countyName, hazards, fetchedAt } = bundle;
    const nowSec = Date.now() / 1000;
    const gauges = gaugeResult?.gauges || [];

    // If the 17-point grid request failed, keep going with the ensemble centre, radar and gauges.
    const all = samples.map((sample, i) => analyze(gridSets ? gridSets[i] : null, sample));
    const ensemble = ensRaw ? parseEnsembleCenter(ensRaw, nowSec) : null;
    if (ensemble) {
      all[0] = analyze(ensemble.syntheticData, samples[0]);
    }

    const center = all[0];
    const steeringWind = ensemble?.steeringWind || null;
    const uniqueCells = gridSets ? uniqueGridCells(all) : 0;

    lastRadarObj = radarObj;
    if (window.CWA_LIVE) {
      window.CWA_LIVE.renderRadarCanvas($('radarCanvas'), radarObj, lat, lon, state.radius);
    }
    updateRadarMetaLine(radarObj);

    const radar = radarObj && window.CWA_LIVE
      ? window.CWA_LIVE.analyzeRadar(radarObj, lat, lon, state.radius, samples, steeringWind, state.threshold)
      : null;

    if (radar?.sampleReads) {
      all.forEach(pt => {
        const r = radar.sampleReads[pt.id];
        if (r) {
          pt.radarDbz = r.dbz;
          pt.radarMm15 = r.mm15;
        }
      });
    }

    const activeDbz = radar?.activeDbz || 18;
    const movement = trend(all, center?.next);
    const nearby = all.slice(1)
      .filter(x => x.current || x.next || x.radarDbz >= activeDbz)
      .sort((a, b) => (b.radarDbz - a.radarDbz) || ((a.current ? 0 : a.next || 1e18) - (b.current ? 0 : b.next || 1e18)))[0];

    const availModels = (ensemble?.modelStats || []).filter(m => m.available);
    const totalModels = availModels.length || 1;
    const agreeNow = ensemble ? ensemble.agreeArr[ensemble.curIdx] : (center.current ? 1 : 0);
    const agreeAtNext = ensemble && center.nextIndex >= 0 ? ensemble.agreeArr[center.nextIndex] : (center.next ? 1 : 0);
    const rainModels3h = availModels.filter(m => m.willRain).length;

    // Ground-truth gauge signals
    const nearestGauge = gauges[0] || null;
    const gaugeWetNow = Boolean(
      (nearestGauge && nearestGauge.distanceKm <= 6 && nearestGauge.p10 >= 0.5) ||
      gauges.filter(g => g.distanceKm <= 10 && g.p10 >= 0.5).length >= 2
    );
    const closeGauges = gauges.filter(g => g.distanceKm <= 6);
    const gaugesAllDry = closeGauges.length >= 2 && closeGauges.every(g => g.p10 === 0 && g.p1h === 0);
    const anyRecentGauge1h = gauges.some(g => g.distanceKm <= 10 && g.p1h >= 0.5);
    const rh = ensemble?.rh;

    // Radar frame age adjustment (conservative 0.5x up to 10 min)
    let radarAgeMin = 0;
    if (radar?.obsTime) {
      const dt = new Date(radar.obsTime);
      if (!Number.isNaN(dt.getTime())) radarAgeMin = pClamp((Date.now() - dt.getTime()) / 60000, 0, 20);
    }
    const radarTimeLabel = radar?.obsTime && window.CWA_LIVE ? window.CWA_LIVE.formatIsoClock(radar.obsTime) : '';
    const radarCenterWet = Boolean(
      radar && (
        radar.center.dbz >= Math.max(24, activeDbz) ||
        (radar.center.dbz >= activeDbz && (anyRecentGauge1h || (rh != null && rh >= 70) || center.current || agreeNow >= 2))
      )
    );
    const radarVirga = Boolean(
      radar && !gaugeWetNow && !radarCenterWet &&
      radar.center.dbz >= activeDbz && radar.center.dbz < 24 &&
      (gaugesAllDry || (rh != null && rh < 68))
    );

    let radarArrival = null;
    if (radar?.upwindArrival) {
      const adjEta = Math.max(1, Math.round(radar.upwindArrival.etaMinutes - Math.min(10, radarAgeMin * 0.5)));
      if (adjEta <= Math.max(state.lead, 90)) {
        radarArrival = { ...radar.upwindArrival, adjEta, arrivalTs: nowSec + adjEta * 60 };
      }
    }

    const activeSources = [];
    if (radar) activeSources.push('CWA雷達');
    if (gauges.length) activeSources.push('雨量站');
    if (totalModels > 1) activeSources.push(`${totalModels}模式`);
    const fusionTag = activeSources.length ? activeSources.join(' + ') : '單模式';

    state.lastData = center?.data || null;
    updatePositionLine(center, countyName);
    renderWarnings(hazards, countyName);
    renderTimeline(center?.data);
    $('updated').textContent = `更新於 ${new Date(fetchedAt).toLocaleTimeString('zh-TW', { hour12: false })}`;

    let fusionText = '';

    if (gaugeWetNow || radarCenterWet) {
      // Estimate stop time blending radar upwind clearing and ensemble dry start
      const radarClearMin = radar?.upwindClear ? Math.max(3, Math.round(radar.upwindClear.clearMinutes - Math.min(8, radarAgeMin * 0.4))) : null;
      const stopMin = radarClearMin != null && center.stopMinutes != null
        ? Math.round((radarClearMin * 0.65) + (center.stopMinutes * 0.35))
        : (radarClearMin ?? center.stopMinutes);
      const stopTs = stopMin != null ? nowSec + stopMin * 60 : center.stop;
      const estMm15 = Math.max(
        gaugeWetNow && nearestGauge ? nearestGauge.p10 * 1.5 : 0,
        radar ? radar.center.mm15 : 0,
        center.currentMm
      );
      const conf = (gaugeWetNow && radarCenterWet) ? 94 : gaugeWetNow ? 90 : (radar.center.dbz >= 30 ? 86 : 78);

      updateRadarVector(steeringWind?.dirFromDeg ?? movement?.bearing);
      renderDots(all, center, activeDbz);
      setMetricLabels({ arrival: '預估雨停', direction: '實測強度', rain: '估計雨量', probability: '信心參考' });
      $('dot').className = 'dot danger';
      $('headline').textContent = stopMin != null ? `預計 ${stopMin} 分鐘後雨停` : '目前正在下雨';
      $('sub').textContent = gaugeWetNow
        ? `最近雨量站「${nearestGauge.name}」（${nearestGauge.distanceKm.toFixed(1)} km）過去 10 分鐘實測 ${nearestGauge.p10.toFixed(1)} mm${radarCenterWet ? `，雷達回波 ${radar.center.dbz} dBZ` : ''}。`
        : `CWA 雷達${radarTimeLabel ? ` ${radarTimeLabel} ` : ' '}偵測中心回波 ${radar.center.dbz} dBZ；${radarClearMin != null ? '已依逆風乾燥空隙與系集推估雨停。' : '逆風側仍見連續回波。'}`;
      $('arrival').textContent = stopTs ? `${clock(stopTs)} 前後` : '預報外';
      $('direction').textContent = radar?.center.dbz >= 10 ? `${radar.center.dbz} dBZ` : '測站確認';
      $('rain').textContent = `${estMm15.toFixed(2)} mm`;
      $('prob').textContent = confidenceText(conf);
      fusionText = `判定依據：${gaugeWetNow ? '地面雨量站實測降雨' : 'CWA 雷達回波確認'}${radarClearMin != null ? `；逆風側約 ${radar.upwindClear.distanceKm.toFixed(1)} km 處出現乾燥帶` : ''}；未來 3 小時 ${rainModels3h}/${totalModels} 個模式預報有雨。`;
      await alertWeather({ current: true, currentMm: estMm15, stop: stopTs, stopMinutes: stopMin });
    } else if (radarArrival) {
      const conf = 64 + (rainModels3h / totalModels) * 18 + (radarArrival.dbz >= 30 ? 8 : 0) + (anyRecentGauge1h ? 4 : 0);
      updateRadarVector(radarArrival.bearing);
      renderDots(all, nearby || center, activeDbz);
      setMetricLabels({ arrival: '雷達預估抵達', direction: '移近方向', rain: '回波強度', probability: '信心參考' });
      $('dot').className = `dot ${radarArrival.adjEta <= state.lead ? 'danger' : 'warn'}`;
      $('headline').textContent = `約 ${radarArrival.adjEta} 分鐘後可能下雨`;
      $('sub').textContent = `CWA 雷達${radarTimeLabel ? ` ${radarTimeLabel} ` : ' '}在${radarArrival.direction}方約 ${radarArrival.distanceKm.toFixed(1)} km 處測得 ${radarArrival.dbz} dBZ 回波，隨 ${Math.round(radarArrival.speedKmh)} km/h 引導氣流移近。`;
      $('arrival').textContent = `${clock(radarArrival.arrivalTs)} 前後`;
      $('direction').textContent = `${radarArrival.direction} ${radarArrival.distanceKm.toFixed(1)} km`;
      $('rain').textContent = `${radarArrival.dbz} dBZ（${radarArrival.mm15.toFixed(2)} mm）`;
      $('prob').textContent = confidenceText(conf);
      fusionText = `判定依據：CWA 雷達實測逆風外推（非僅靠數值模式內插），並交叉比對 ${rainModels3h}/${totalModels} 個模式未來 3 小時預報。`;
      if (radarArrival.adjEta <= state.lead) {
        await alertWeather({ next: radarArrival.arrivalTs, minutes: radarArrival.adjEta, direction: radarArrival.direction, mm: radarArrival.mm15 });
      } else {
        await clearAppBadgeSafe();
      }
    } else if (radarVirga) {
      updateRadarVector(steeringWind?.dirFromDeg);
      renderDots(all, center, activeDbz);
      setMetricLabels({ arrival: '地面實測', direction: '上方回波', rain: '相對濕度', probability: '判定' });
      $('dot').className = 'dot warn';
      $('headline').textContent = '上方有微弱高空回波';
      $('sub').textContent = `雷達測得 ${radar.center.dbz} dBZ，但鄰近 ${closeGauges.length} 座地面雨量站皆為 0.0 mm，可能為未落地雨幡（virga）或極細毛毛雨。`;
      $('arrival').textContent = '0.0 mm';
      $('direction').textContent = `${radar.center.dbz} dBZ`;
      $('rain').textContent = rh != null ? `${rh}%` : '—';
      $('prob').textContent = '待觀察';
      fusionText = `判定依據：透過 CWA 地面雨量站交叉驗證，避免把微弱高空回波誤報為明顯降雨。`;
      await clearAppBadgeSafe();
    } else if (center.next && (agreeAtNext >= 2 || totalModels === 1 || radar?.nearestEcho)) {
      const arrival = movement
        ? pClamp((center.next * 2 + movement.projected) / 3, center.next - 900, center.next + 900)
        : center.next;
      const minutes = Math.max(0, Math.round((arrival * 1000 - nowSec * 1000) / 60000));
      const conf = 46 + (agreeAtNext / totalModels) * 32 + (radar?.nearestEcho ? 10 : 0) + (movement ? 6 : 0) - ((center.gridOffsetKm || 0) > 3 ? 6 : 0);
      updateRadarVector(movement?.bearing ?? radar?.nearestEcho?.bearing ?? steeringWind?.dirFromDeg);
      renderDots(all, movement?.inner || nearby || center, activeDbz);
      setMetricLabels({ arrival: '預估抵達', direction: '模式共識', rain: '系集雨量', probability: '信心參考' });
      $('dot').className = `dot ${minutes <= state.lead ? 'danger' : 'warn'}`;
      $('headline').textContent = minutes <= 0 ? '目前可能開始下雨' : `約 ${minutes} 分鐘後可能下雨`;
      $('sub').textContent = `${agreeAtNext}/${totalModels} 個數值模式在 ${clock(arrival)} 前後達降雨門檻${radar?.nearestEcho ? `；雷達另於${radar.nearestEcho.direction}方 ${radar.nearestEcho.distanceKm.toFixed(1)} km 測得 ${radar.nearestEcho.dbz} dBZ 回波` : '；目前雷達尚未見直指本區回波'}。`;
      $('arrival').textContent = `${clock(arrival)} ±15分`;
      $('direction').textContent = `${agreeAtNext}/${totalModels} 模式${movement ? `・${movement.direction}` : ''}`;
      $('rain').textContent = `${center.mm.toFixed(2)} mm`;
      $('prob').textContent = confidenceText(conf);
      fusionText = `判定依據：${agreeAtNext}/${totalModels} 模式加權系集共識${radar ? '（雷達目前逆風側無強回波，持續追蹤）' : ''}。`;
      await alertWeather({ ...center, next: arrival, minutes, direction: movement?.direction || '未明' });
    } else if (center.next && totalModels >= 3 && agreeAtNext === 1) {
      updateRadarVector(null);
      renderDots(all, nearby || center, activeDbz);
      setMetricLabels({ arrival: '可能時段', direction: '模式共識', rain: '系集雨量', probability: '信心參考' });
      $('dot').className = 'dot warn';
      $('headline').textContent = `零星降雨機率偏低（1/${totalModels} 模式）`;
      $('sub').textContent = `僅 1 個模式在 ${clock(center.next)} 預報有雨，其餘 ${totalModels - 1} 個模式偏乾且雷達無直指回波，暫不發送高警戒通知。`;
      $('arrival').textContent = clock(center.next);
      $('direction').textContent = `1/${totalModels} 模式`;
      $('rain').textContent = `${center.mm.toFixed(2)} mm`;
      $('prob').textContent = confidenceText(34);
      fusionText = `判定依據：多模式過濾單一離群預報，降低誤報率；可在下方檢視各模式明細。`;
      await clearAppBadgeSafe();
    } else if (radar?.nearestEcho || nearby) {
      const ne = radar?.nearestEcho;
      updateRadarVector(ne?.bearing ?? null);
      renderDots(all, nearby || center, activeDbz);
      setMetricLabels({ arrival: '中心抵達', direction: '附近方向', rain: ne ? '附近回波' : '鄰近雨量', probability: '判定' });
      $('dot').className = 'dot warn';
      $('headline').textContent = '附近有雨，目前未直指你的位置';
      $('sub').textContent = ne
        ? `CWA 雷達在${ne.direction}方約 ${ne.distanceKm.toFixed(1)} km 處偵測到 ${ne.dbz} dBZ 回波，但不在目前引導氣流正上風處。`
        : '周圍格點有局部降雨訊號，但中心 4 模式系集與雷達皆未確認會抵達。';
      $('arrival').textContent = '尚未確認';
      $('direction').textContent = ne ? `${ne.direction} ${ne.distanceKm.toFixed(1)} km` : nearby.direction;
      $('rain').textContent = ne ? `${ne.dbz} dBZ` : `${(nearby.current ? nearby.currentMm : nearby.mm).toFixed(2)} mm`;
      $('prob').textContent = '僅附近提示';
      fusionText = `判定依據：${ne ? 'CWA 雷達實測鄰近回波，上風向路徑安全' : '鄰近格點提示，中心系集偏乾'}。`;
      await clearAppBadgeSafe();
    } else {
      updateRadarVector(null);
      renderDots(all, null, activeDbz);
      setMetricLabels({ arrival: '預估抵達', direction: '模式共識', rain: '預估雨量', probability: '信心參考' });
      $('dot').className = 'dot safe';
      $('headline').textContent = '目前範圍內無明顯降雨';
      $('sub').textContent = `${radar ? 'CWA 雷達、' : ''}${gauges.length ? '鄰近雨量站與 ' : ''}${totalModels} 模式系集皆未達穩定降雨門檻。`;
      $('arrival').textContent = '無';
      $('direction').textContent = `${rainModels3h}/${totalModels} 有雨`;
      $('rain').textContent = '0.00 mm';
      $('prob').textContent = confidenceText(radar && gauges.length ? 88 : 74);
      fusionText = `判定依據：${activeSources.join('、')} 交叉確認無明顯降雨訊號。`;
      await clearAppBadgeSafe();
    }

    renderEvidence(gauges, ensemble?.modelStats || [], steeringWind, uniqueCells, fusionText, fusionTag);
    await saveBackgroundConfig();
    if (!silent) message(`偵測完成（${fusionTag}）${gridError ? '；外圈格點暫時無法取得，改以中心系集與雷達判定' : ''}。`);
  }

  function showFailure(error) {
    const raw = error?.message || '';
    const offline = error instanceof TypeError || /failed to fetch|load failed|networkerror/i.test(raw) || navigator.onLine === false;
    const text = offline ? '網路連線中斷或不穩' : (raw || '未知錯誤');
    // Keep the last good result on screen if it is for this same place.
    if (state.lastSuccessAt && lastBundle && lastBundle.key === bundleKey()) {
      const at = new Date(state.lastSuccessAt).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
      $('updated').textContent = `更新失敗・沿用 ${at} 結果`;
      message(`${text}；先保留上次結果，稍後自動重試。`, true);
      return;
    }
    $('dot').className = 'dot danger';
    $('headline').textContent = '預報取得失敗';
    $('sub').textContent = '請檢查網路後再試一次。';
    message(text, true);
  }

  forecast = async function precisionForecast(silent = false) {
    if (!state.pos) return;
    const seq = ++forecastSeq;
    if (activeController) activeController.abort();
    const controller = new AbortController();
    activeController = controller;

    if (!silent) message('正在整合 CWA 雷達、雨量站與 4 模式預報…');
    setLoading(true);
    state.inFlight = true;

    try {
      const bundle = await fetchBundle(controller.signal);
      if (seq !== forecastSeq) return;
      lastBundle = bundle;
      await evaluate(bundle, silent);
      state.lastSuccessAt = bundle.fetchedAt;
    } catch (error) {
      if (controller.signal.aborted || seq !== forecastSeq) return;
      console.warn(error);
      showFailure(error);
    } finally {
      if (seq === forecastSeq) {
        setLoading(false);
        state.inFlight = false;
      }
    }
  };

  window.reevaluateForecast = async function reevaluateForecast() {
    if (!lastBundle || lastBundle.key !== bundleKey()) return forecast(true);
    try {
      await evaluate(lastBundle, true);
      message('已依新設定重新判定（沿用最新資料）。');
    } catch (error) {
      console.warn(error);
      forecast(true);
    }
  };

  got = async function precisionGot(position) {
    if (state.manualLocation) return;
    const candidate = {
      latitude: position.coords.latitude,
      longitude: position.coords.longitude,
      accuracy: Math.round(position.coords.accuracy || 9999),
      manual: false,
      timestamp: position.timestamp || Date.now()
    };
    const old = state.pos;
    const wasCached = Boolean(old?.cached);
    if (old && !old.manual && !wasCached && Date.now() - old.timestamp < 120000 && candidate.accuracy > Math.max(1000, old.accuracy * 1.8)) {
      return;
    }
    state.pos = candidate;
    updatePositionLine(null, null);
    setLocationChip(`GPS ±${candidate.accuracy} m`, false);
    setState('locationState', candidate.accuracy <= 100 ? '高精度' : '已開啟', candidate.accuracy <= 300 ? 'on' : 'wait');
    updateCityPickerUI();
    await saveBackgroundConfig();
    const moved = old && !old.manual ? km(old.latitude, old.longitude, candidate.latitude, candidate.longitude) : Infinity;
    const moveThreshold = Math.max(0.3, ((old?.accuracy || 0) + candidate.accuracy) / 2000);
    if (wasCached && moved < moveThreshold && lastBundle && !state.inFlight) {
      // Fresh fix is next to the last-known one: re-use the data just fetched for it.
      lastBundle.key = bundleKey();
      evaluate(lastBundle, true).catch(() => forecast(true));
      return;
    }
    if (!old || old.manual || wasCached || moved >= moveThreshold || candidate.accuracy < old.accuracy * 0.65) {
      forecast();
    }
  };

  start = function precisionStart(automatic = false) {
    if (!navigator.geolocation) return positionError({ code: 2 });
    message(automatic ? '正在自動取得高精度位置…' : '正在重新取得高精度位置…');
    setLocationChip(state.pos?.cached ? '上次位置・GPS 更新中' : 'GPS 定位中…', false);
    if (state.watch !== null) navigator.geolocation.clearWatch(state.watch);
    state.watch = navigator.geolocation.watchPosition(got, positionError, {
      enableHighAccuracy: true,
      maximumAge: 15000,
      timeout: 25000
    });
    scheduleRefresh();
    $('start').textContent = '重新定位';
  };
})();
