'use strict';

// CWA keyless live accuracy layer:
// - O-A0058-006: transparent 6-radar composite reflectivity PNG (3600x3600, 118-124E, 20.5-26.5N)
// - O-A0002-001: 1,297 automatic 10-min rain gauges (WGS84, cached in IndexedDB)
// - W-C0033-001: live weather hazards/advisories per county
(() => {
  const RADAR_META_URL = 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Observation/O-A0058-006.json';
  const RADAR_PNG_FALLBACK = 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Observation/O-A0058-006.png';
  const GAUGES_URL = 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Observation/O-A0002-001.json';
  const HAZARDS_URL = 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Warning/W-C0033-001.json';

  const DEFAULT_BOUNDS = { lonMin: 118.0, lonMax: 124.0, latMin: 20.5, latMax: 26.5 };
  const RADAR_TTL_MS = 6 * 60 * 1000;
  const GAUGE_TTL_MS = 8 * 60 * 1000;
  const HAZARD_TTL_MS = 5 * 60 * 1000;
  const GAUGE_DB_KEY = 'cwaGaugesV1';
  const KM_PER_DEG_LAT = 111.195;

  const DIRS_8 = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
  const DIRS_16 = ['北', '北北東', '東北', '東北東', '東', '東南東', '東南', '南南東', '南', '南南西', '西南', '西南西', '西', '西北西', '西北', '北北西'];

  // Exact 0..65 dBZ RGB palette sampled from CWA O-A0058-003 official colorbar.
  const DBZ_LUT = [
    [0,255,255],[0,236,255],[0,218,255],[0,200,255],[0,182,255],[0,163,255],[0,145,255],[0,127,255],[0,109,255],[0,91,255],
    [0,72,255],[0,54,255],[0,36,255],[0,18,255],[0,0,255],[0,255,0],[0,244,0],[0,233,0],[0,222,0],[0,211,0],
    [0,200,0],[0,190,0],[0,180,0],[0,170,0],[0,160,0],[0,150,0],[51,171,0],[102,192,0],[153,213,0],[204,234,0],
    [255,255,0],[255,244,0],[255,233,0],[255,222,0],[255,211,0],[255,200,0],[255,184,0],[255,168,0],[255,152,0],[255,136,0],
    [255,120,0],[255,96,0],[255,72,0],[255,48,0],[255,24,0],[255,0,0],[244,0,0],[233,0,0],[222,0,0],[211,0,0],
    [200,0,0],[190,0,0],[180,0,0],[170,0,0],[160,0,0],[150,0,0],[171,0,51],[192,0,102],[213,0,153],[234,0,204],
    [255,0,255],[234,0,255],[213,0,255],[192,0,255],[171,0,255],[150,0,255]
  ];

  const EXACT_RGB = new Map();
  DBZ_LUT.forEach(([r, g, b], dbz) => {
    EXACT_RGB.set((r << 16) | (g << 8) | b, dbz);
  });

  let radarCache = null;
  let radarInflight = null;
  let gaugeCache = null;
  let gaugeInflight = null;
  let hazardCache = null;
  let hazardInflight = null;

  function rgbToDbz(r, g, b) {
    const key = (r << 16) | (g << 8) | b;
    const exact = EXACT_RGB.get(key);
    if (exact !== undefined) return exact;
    let bestDbz = -1;
    let bestDist = 48 * 48;
    for (let i = 0; i < DBZ_LUT.length; i += 1) {
      const dr = r - DBZ_LUT[i][0];
      const dg = g - DBZ_LUT[i][1];
      const db = b - DBZ_LUT[i][2];
      const d2 = dr * dr + dg * dg + db * db;
      if (d2 < bestDist) {
        bestDist = d2;
        bestDbz = i;
      }
    }
    return bestDbz;
  }

  // Standard Marshall-Palmer Z-R relation: Z = 200 * R^1.6
  function dbzToMm15(dbz) {
    if (!Number.isFinite(dbz) || dbz < 5) return 0;
    const z = Math.pow(10, dbz / 10);
    const mmPerHour = Math.pow(z / 200, 1 / 1.6);
    return mmPerHour * 0.25;
  }

  function mm15ToDbz(mm15) {
    if (!Number.isFinite(mm15) || mm15 <= 0.01) return 10;
    const mmPerHour = mm15 * 4;
    const z = 200 * Math.pow(mmPerHour, 1.6);
    return 10 * Math.log10(z);
  }

  function bearingToDir(deg, fine = false) {
    if (!Number.isFinite(deg)) return '未明';
    const norm = ((deg % 360) + 360) % 360;
    if (fine) return DIRS_16[Math.round(norm / 22.5) % 16];
    return DIRS_8[Math.round(norm / 45) % 8];
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad;
    const dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 12742 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function isInTaiwanRadar(lat, lon) {
    return lat >= 20.55 && lat <= 26.45 && lon >= 118.05 && lon <= 123.95;
  }

  function parseRange(str, fallbackMin, fallbackMax) {
    if (typeof str !== 'string') return [fallbackMin, fallbackMax];
    const parts = str.split('-').map(Number);
    if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[1] > parts[0]) {
      return parts;
    }
    return [fallbackMin, fallbackMax];
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('雷達影像載入失敗'));
      img.src = url;
    });
  }

  async function fetchRadar(force = false) {
    if (!force && radarCache && Date.now() - radarCache.fetchedAt < RADAR_TTL_MS) {
      return radarCache;
    }
    if (radarInflight) return radarInflight;

    radarInflight = (async () => {
      let bounds = { ...DEFAULT_BOUNDS };
      let obsTime = null;
      let pngUrl = RADAR_PNG_FALLBACK;
      try {
        const metaRes = await fetch(`${RADAR_META_URL}?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-cache' });
        if (metaRes.ok) {
          const meta = await metaRes.json();
          const ds = meta?.cwaopendata?.dataset || {};
          const ps = ds?.datasetInfo?.parameterSet || {};
          const [lonMin, lonMax] = parseRange(ps.LongitudeRange, DEFAULT_BOUNDS.lonMin, DEFAULT_BOUNDS.lonMax);
          const [latMin, latMax] = parseRange(ps.LatitudeRange, DEFAULT_BOUNDS.latMin, DEFAULT_BOUNDS.latMax);
          bounds = { lonMin, lonMax, latMin, latMax };
          obsTime = ds.DateTime || meta?.cwaopendata?.sent || null;
          if (ds?.resource?.ProductURL) pngUrl = ds.resource.ProductURL;
        }
      } catch {}

      const cacheBust = obsTime ? encodeURIComponent(obsTime) : Math.floor(Date.now() / 120000);
      const img = await loadImage(`${pngUrl}?v=${cacheBust}`);
      radarCache = { img, bounds, obsTime, fetchedAt: Date.now() };
      return radarCache;
    })().finally(() => {
      radarInflight = null;
    });

    return radarInflight;
  }

  // Safely draw equirectangular lat/lon crop onto a square canvas, clipping near edges.
  function drawGeoCrop(ctx, size, radar, centerLat, centerLon, halfKm, smooth) {
    ctx.clearRect(0, 0, size, size);
    if (!radar?.img) return;
    const { img, bounds } = radar;
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return;

    const dLat = halfKm / KM_PER_DEG_LAT;
    const dLon = halfKm / (KM_PER_DEG_LAT * Math.max(0.2, Math.cos(centerLat * Math.PI / 180)));

    const reqLonMin = centerLon - dLon;
    const reqLonMax = centerLon + dLon;
    const reqLatMin = centerLat - dLat;
    const reqLatMax = centerLat + dLat;

    const lonSpan = bounds.lonMax - bounds.lonMin;
    const latSpan = bounds.latMax - bounds.latMin;

    const rawSx0 = ((reqLonMin - bounds.lonMin) / lonSpan) * w;
    const rawSx1 = ((reqLonMax - bounds.lonMin) / lonSpan) * w;
    const rawSy0 = ((bounds.latMax - reqLatMax) / latSpan) * h;
    const rawSy1 = ((bounds.latMax - reqLatMin) / latSpan) * h;

    const sx0 = Math.max(0, Math.min(w, rawSx0));
    const sx1 = Math.max(0, Math.min(w, rawSx1));
    const sy0 = Math.max(0, Math.min(h, rawSy0));
    const sy1 = Math.max(0, Math.min(h, rawSy1));
    if (sx1 - sx0 <= 0.5 || sy1 - sy0 <= 0.5) return;

    const scaleX = size / (rawSx1 - rawSx0);
    const scaleY = size / (rawSy1 - rawSy0);
    const dx = (sx0 - rawSx0) * scaleX;
    const dy = (sy0 - rawSy0) * scaleY;
    const dw = (sx1 - sx0) * scaleX;
    const dh = (sy1 - sy0) * scaleY;

    ctx.imageSmoothingEnabled = smooth;
    ctx.drawImage(img, sx0, sy0, sx1 - sx0, sy1 - sy0, dx, dy, dw, dh);
  }

  // The composite PNG is the ~0.0125° (≈1.3 km) QPESUMS grid blown up with hard edges,
  // so a zoomed crop looks blocky. Sample it at ~2 px per grid cell, then upscale smoothly.
  const NATIVE_CELL_DEG = 0.0125;
  let smoothCanvas = null;

  function renderRadarCanvas(canvas, radar, centerLat, centerLon, displayRadiusKm) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (!radar || !isInTaiwanRadar(centerLat, centerLon)) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    // Outer ring of the 17 dots is at 35% of radar box = 70% of radius, so edge = displayRadiusKm / 0.7.
    const edgeKm = displayRadiusKm / 0.7;
    const size = canvas.width;
    const spanDegLon = (2 * edgeKm) / (KM_PER_DEG_LAT * Math.max(0.2, Math.cos(centerLat * Math.PI / 180)));
    const cells = spanDegLon / NATIVE_CELL_DEG;
    const small = Math.max(8, Math.min(size, Math.round(cells * 2)));
    if (small >= size / 2) {
      drawGeoCrop(ctx, size, radar, centerLat, centerLon, edgeKm, true);
      return;
    }
    if (!smoothCanvas) smoothCanvas = document.createElement('canvas');
    smoothCanvas.width = small;
    smoothCanvas.height = small;
    const sctx = smoothCanvas.getContext('2d');
    if (!sctx) {
      drawGeoCrop(ctx, size, radar, centerLat, centerLon, edgeKm, true);
      return;
    }
    sctx.imageSmoothingQuality = 'high';
    drawGeoCrop(sctx, small, radar, centerLat, centerLon, edgeKm, true);
    ctx.clearRect(0, 0, size, size);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(smoothCanvas, 0, 0, small, small, 0, 0, size, size);
  }

  function analyzeRadar(radar, centerLat, centerLon, displayRadiusKm, samples, steeringWind, thresholdMm15) {
    if (!radar?.img || !isInTaiwanRadar(centerLat, centerLon)) return null;

    const scanRadiusKm = Math.max(displayRadiusKm * 1.45, 36);
    const size = 200;
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const ctx = off.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    drawGeoCrop(ctx, size, radar, centerLat, centerLon, scanRadiusKm, false);
    let pixels;
    try {
      pixels = ctx.getImageData(0, 0, size, size).data;
    } catch {
      return null;
    }

    const dLat = scanRadiusKm / KM_PER_DEG_LAT;
    const dLon = scanRadiusKm / (KM_PER_DEG_LAT * Math.max(0.2, Math.cos(centerLat * Math.PI / 180)));

    function sampleAtLatLon(lat, lon) {
      const fx = ((lon - (centerLon - dLon)) / (2 * dLon)) * (size - 1);
      const fy = (((centerLat + dLat) - lat) / (2 * dLat)) * (size - 1);
      const cx = Math.round(fx);
      const cy = Math.round(fy);
      if (cx < 1 || cy < 1 || cx >= size - 1 || cy >= size - 1) {
        return { dbz: 0, peakDbz: 0, mm15: 0, coverage: 0 };
      }
      const vals = [];
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const idx = ((cy + dy) * size + (cx + dx)) * 4;
          if (pixels[idx + 3] < 120) continue;
          const dbz = rgbToDbz(pixels[idx], pixels[idx + 1], pixels[idx + 2]);
          if (dbz >= 5) vals.push(dbz);
        }
      }
      // Require >= 2 of 9 pixels active to reject single-pixel radar clutter.
      if (vals.length < 2) return { dbz: 0, peakDbz: 0, mm15: 0, coverage: vals.length / 9 };
      vals.sort((a, b) => a - b);
      const q75 = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.72))];
      const peakDbz = vals[vals.length - 1];
      return {
        dbz: q75,
        peakDbz,
        mm15: dbzToMm15(q75),
        coverage: vals.length / 9
      };
    }

    function stepLatLon(bearingDeg, distKm) {
      const rad = bearingDeg * Math.PI / 180;
      const lat = centerLat + (distKm * Math.cos(rad)) / KM_PER_DEG_LAT;
      const lon = centerLon + (distKm * Math.sin(rad)) / (KM_PER_DEG_LAT * Math.max(0.2, Math.cos(centerLat * Math.PI / 180)));
      return [lat, lon];
    }

    const activeDbz = Math.max(17, Math.min(38, Math.round(mm15ToDbz(thresholdMm15))));
    const center = sampleAtLatLon(centerLat, centerLon);
    const sampleReads = {};
    (samples || []).forEach(pt => {
      sampleReads[pt.id] = sampleAtLatLon(pt.lat, pt.lon);
    });

    // All-direction nearest coherent echo within display/18 km
    const searchKm = Math.min(scanRadiusKm - 1, Math.max(displayRadiusKm + 2, 18));
    let nearestEcho = null;
    for (let dist = 1.5; dist <= searchKm && !nearestEcho; dist += 1.5) {
      for (let b = 0; b < 360; b += 22.5) {
        const [slat, slon] = stepLatLon(b, dist);
        const s = sampleAtLatLon(slat, slon);
        if (s.dbz >= activeDbz) {
          nearestEcho = {
            distanceKm: dist,
            bearing: b,
            direction: bearingToDir(b),
            dbz: s.dbz,
            mm15: s.mm15
          };
          break;
        }
      }
    }

    // Upwind advection trace along 850 hPa steering wind (meteorological FROM direction).
    let upwindArrival = null;
    let upwindClear = null;
    const speedKmh = steeringWind?.speedKmh;
    const dirFromDeg = steeringWind?.dirFromDeg;
    const weakWind = !Number.isFinite(speedKmh) || speedKmh < 6 || !Number.isFinite(dirFromDeg);

    if (!weakWind) {
      const stepKm = 0.75;
      const maxSteps = Math.floor((scanRadiusKm - 1) / stepKm);
      const profile = [];
      for (let i = 1; i <= maxSteps; i += 1) {
        const dist = i * stepKm;
        const main = sampleAtLatLon(...stepLatLon(dirFromDeg, dist));
        const left = sampleAtLatLon(...stepLatLon(dirFromDeg - 16, dist));
        const right = sampleAtLatLon(...stepLatLon(dirFromDeg + 16, dist));
        const wet = main.dbz >= activeDbz ||
          (left.dbz >= activeDbz && right.dbz >= activeDbz) ||
          Math.max(left.dbz, right.dbz) >= activeDbz + 5;
        const dbz = Math.max(main.dbz, Math.round((left.dbz + right.dbz) / 2));
        profile.push({ dist, wet, dbz, peakDbz: Math.max(main.peakDbz, left.peakDbz, right.peakDbz) });
      }

      if (center.dbz < activeDbz) {
        for (let i = 0; i < profile.length - 1; i += 1) {
          if (profile[i].wet && profile[i + 1].wet) {
            const slice = profile.slice(i, Math.min(profile.length, i + 6)).filter(p => p.wet);
            const peakDbz = Math.max(...slice.map(p => p.dbz));
            const distanceKm = profile[i].dist;
            const etaMinutes = Math.max(1, Math.round((distanceKm / speedKmh) * 60));
            upwindArrival = {
              distanceKm,
              etaMinutes,
              dbz: peakDbz,
              mm15: dbzToMm15(peakDbz),
              bearing: dirFromDeg,
              direction: bearingToDir(dirFromDeg),
              speedKmh
            };
            break;
          }
        }
      } else {
        let dryRun = 0;
        for (let i = 0; i < profile.length; i += 1) {
          if (profile[i].dbz < Math.max(15, activeDbz - 3)) {
            dryRun += 1;
            if (dryRun >= 4) {
              const clearKm = profile[i - 3].dist;
              upwindClear = {
                distanceKm: clearKm,
                clearMinutes: Math.max(3, Math.round((clearKm / speedKmh) * 60)),
                speedKmh
              };
              break;
            }
          } else {
            dryRun = 0;
          }
        }
      }
    }

    return {
      obsTime: radar.obsTime,
      activeDbz,
      scanRadiusKm,
      center,
      sampleReads,
      nearestEcho,
      upwindArrival,
      upwindClear,
      weakWind
    };
  }

  function safeRain(val) {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 && n < 5000 ? n : null;
  }

  async function loadAllGauges(force = false) {
    if (!force && gaugeCache && Date.now() - gaugeCache.savedAt < GAUGE_TTL_MS) {
      return gaugeCache.rows;
    }
    if (!force && typeof dbGet === 'function') {
      const stored = await dbGet(GAUGE_DB_KEY);
      if (stored && Array.isArray(stored.rows) && Date.now() - stored.savedAt < GAUGE_TTL_MS) {
        gaugeCache = stored;
        return stored.rows;
      }
    }
    if (gaugeInflight) return gaugeInflight;

    gaugeInflight = (async () => {
      const res = await fetch(`${GAUGES_URL}?t=${Math.floor(Date.now() / 120000)}`, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`CWA 雨量站回應 ${res.status}`);
      const json = await res.json();
      const rawStations = json?.cwaopendata?.dataset?.Station || [];
      const list = Array.isArray(rawStations) ? rawStations : [rawStations];
      const rows = [];
      for (const st of list) {
        const coords = st?.GeoInfo?.Coordinates || [];
        const cArr = Array.isArray(coords) ? coords : [coords];
        const wgs = cArr.find(c => c?.CoordinateName === 'WGS84') || cArr[0];
        const lat = Number(wgs?.StationLatitude);
        const lon = Number(wgs?.StationLongitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const re = st?.RainfallElement || {};
        const p10 = safeRain(re?.Past10Min?.Precipitation);
        const p1h = safeRain(re?.Past1hr?.Precipitation);
        const p24 = safeRain(re?.Past24hr?.Precipitation);
        if (p10 === null && p1h === null && p24 === null) continue;
        rows.push([
          String(st.StationName || ''),
          String(st?.GeoInfo?.CountyName || ''),
          String(st?.GeoInfo?.TownName || ''),
          lat,
          lon,
          p10 ?? 0,
          p1h ?? 0,
          p24 ?? 0,
          String(st?.ObsTime?.DateTime || '')
        ]);
      }
      const packed = { savedAt: Date.now(), rows };
      gaugeCache = packed;
      if (typeof dbSet === 'function') dbSet(GAUGE_DB_KEY, packed).catch(() => {});
      return rows;
    })().finally(() => {
      gaugeInflight = null;
    });

    return gaugeInflight;
  }

  async function fetchNearestGauges(lat, lon, limit = 3) {
    if (!isInTaiwanRadar(lat, lon)) return { gauges: [], countyName: null };
    try {
      const rows = await loadAllGauges();
      const scored = [];
      for (const r of rows) {
        if (Math.abs(r[3] - lat) > 0.35 || Math.abs(r[4] - lon) > 0.35) continue;
        const dist = haversineKm(lat, lon, r[3], r[4]);
        if (dist <= 35) {
          scored.push({
            name: r[0],
            county: r[1],
            town: r[2],
            lat: r[3],
            lon: r[4],
            p10: r[5],
            p1h: r[6],
            p24: r[7],
            obsTime: r[8],
            distanceKm: dist
          });
        }
      }
      scored.sort((a, b) => a.distanceKm - b.distanceKm);
      const top = scored.slice(0, limit);
      const countyName = top[0] && top[0].distanceKm <= 25 ? top[0].county : null;
      return { gauges: top, countyName };
    } catch (err) {
      console.warn('CWA gauges unavailable:', err);
      return { gauges: [], countyName: null };
    }
  }

  function normalizeCountyLabel(name = '') {
    const clean = String(name).trim().replace(/台/g, '臺');
    if (clean === '宜蘭羅東') return '宜蘭縣';
    return clean;
  }

  async function fetchHazardsForCounty(countyName) {
    const target = normalizeCountyLabel(countyName);
    if (!target) return [];
    try {
      if (!hazardCache || Date.now() - hazardCache.savedAt >= HAZARD_TTL_MS) {
        if (!hazardInflight) {
          hazardInflight = fetch(`${HAZARDS_URL}?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-cache' })
            .then(r => {
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return r.json();
            })
            .then(json => {
              const locs = json?.cwaopendata?.dataset?.location || [];
              const arr = Array.isArray(locs) ? locs : [locs];
              const byCounty = new Map();
              for (const loc of arr) {
                const cname = normalizeCountyLabel(loc?.locationName || '');
                const hz = loc?.hazardConditions?.hazards;
                if (!cname || !hz) continue;
                const list = Array.isArray(hz) ? hz : [hz];
                const items = [];
                const seen = new Set();
                for (const h of list) {
                  const phen = String(h?.info?.phenomena || '').trim();
                  const sig = String(h?.info?.significance || '').trim();
                  const label = `${phen}${sig}`;
                  if (!label || seen.has(label)) continue;
                  seen.add(label);
                  items.push({ label, phenomena: phen, significance: sig, endTime: h?.validTime?.endTime || '' });
                }
                if (items.length) byCounty.set(cname, items);
              }
              hazardCache = { savedAt: Date.now(), byCounty };
              return hazardCache;
            })
            .finally(() => {
              hazardInflight = null;
            });
        }
        await hazardInflight;
      }
      return hazardCache?.byCounty?.get(target) || [];
    } catch (err) {
      console.warn('CWA hazards unavailable:', err);
      return [];
    }
  }

  function formatIsoClock(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('zh-TW', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Taipei'
    }).format(d);
  }

  window.CWA_LIVE = {
    isInTaiwanRadar,
    dbzToMm15,
    bearingToDir,
    formatIsoClock,
    fetchRadar,
    renderRadarCanvas,
    analyzeRadar,
    fetchNearestGauges,
    fetchHazardsForCounty
  };
})();
