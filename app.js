'use strict';

const $ = id => document.getElementById(id);
const dirs = ['中心', '北', '東北', '東', '東南', '南', '西南', '西', '西北'];
const bearings = [null, 0, 45, 90, 135, 180, 225, 270, 315];
const DB_NAME = 'rain-guard-db';
const DB_STORE = 'kv';
const BG_TAG = 'rain-guard-check';
const DRY_CONFIRM_SLOTS = 2;
const REFRESH_MS = 5 * 60 * 1000;
const STALE_MS = 2 * 60 * 1000;
const LAST_KNOWN_MAX_AGE = 12 * 60 * 60 * 1000;

const TAIWAN_CITIES = [
  { name: '基隆市', lat: 25.1283, lon: 121.7419 },
  { name: '臺北市', lat: 25.0375, lon: 121.5637, quick: true },
  { name: '新北市', lat: 25.0120, lon: 121.4657 },
  { name: '桃園市', lat: 24.9937, lon: 121.3010 },
  { name: '新竹市', lat: 24.8138, lon: 120.9675 },
  { name: '新竹縣', lat: 24.8390, lon: 121.0177 },
  { name: '苗栗縣', lat: 24.5602, lon: 120.8214 },
  { name: '臺中市', lat: 24.1477, lon: 120.6736, quick: true },
  { name: '彰化縣', lat: 24.0756, lon: 120.5440 },
  { name: '南投縣', lat: 23.9609, lon: 120.9719 },
  { name: '雲林縣', lat: 23.7092, lon: 120.4313 },
  { name: '嘉義市', lat: 23.4801, lon: 120.4491 },
  { name: '嘉義縣', lat: 23.4518, lon: 120.2555 },
  { name: '臺南市', lat: 22.9997, lon: 120.2270, quick: true },
  { name: '高雄市', lat: 22.6273, lon: 120.3014, quick: true },
  { name: '屏東縣', lat: 22.5519, lon: 120.5488 },
  { name: '宜蘭縣', lat: 24.7021, lon: 121.7378 },
  { name: '宜蘭羅東', lat: 24.6770, lon: 121.7669, quick: true },
  { name: '花蓮縣', lat: 23.9911, lon: 121.6112, quick: true },
  { name: '臺東縣', lat: 22.7554, lon: 121.1500 },
  { name: '澎湖縣', lat: 23.5712, lon: 119.5793, quick: true },
  { name: '金門縣', lat: 24.4368, lon: 118.3186 },
  { name: '連江縣', lat: 26.1605, lon: 119.9517 }
];

function loadSavedManualCity() {
  try {
    const raw = localStorage.rainGuardManualLocation;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Number.isFinite(parsed.latitude) && Number.isFinite(parsed.longitude) && parsed.label) {
      return parsed;
    }
  } catch {}
  return null;
}

const state = {
  pos: null,
  watch: null,
  timer: null,
  sw: null,
  lastData: null,
  selectedSampleId: null,
  lastAlert: localStorage.rainGuardLastAlert || '',
  radius: +(localStorage.rainGuardRadius || 5),
  threshold: +(localStorage.rainGuardThreshold || 0.1),
  lead: +(localStorage.rainGuardLead || 60),
  autoLocate: localStorage.rainGuardAutoLocate !== '0',
  manualLocation: loadSavedManualCity(),
  lastSuccessAt: 0,
  inFlight: false
};

const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
const isStandalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const clock = timestamp => new Intl.DateTimeFormat('zh-TW', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
}).format(new Date(timestamp * 1000));

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function message(text, error = false) {
  const el = $('msg');
  if (!el) return;
  el.textContent = text;
  el.style.color = error ? '#ffb0be' : '';
}

function setLoading(active) {
  ['refresh', 'topRefresh'].forEach(id => {
    const btn = $(id);
    if (!btn) return;
    btn.classList.toggle('spinning', active);
    btn.disabled = active;
  });
}

function setState(id, text, kind = 'wait') {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.className = `state ${kind}`;
}

function setLocationChip(text, isManual = false) {
  const el = $('locationChip');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('manual', Boolean(isManual));
}

function setMetricLabels({ arrival = '預估抵達', direction = '接近方向', rain = '預估雨量', probability = '信心參考' } = {}) {
  $('arrivalLabel').textContent = arrival;
  $('directionLabel').textContent = direction;
  $('rainLabel').textContent = rain;
  $('probLabel').textContent = probability;
}

function notificationsGranted() {
  return 'Notification' in window && Notification.permission === 'granted';
}

// Auto-refresh every 5 minutes. Hidden pages only refresh when notifications are on
// (desktop background tabs still need foreground alerts); iOS suspends hidden PWAs anyway.
function scheduleRefresh() {
  clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (document.hidden && !notificationsGranted()) return;
    forecast(true);
  }, REFRESH_MS);
}

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(DB_STORE)) {
        request.result.createObjectStore(DB_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function dbGet(key) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(DB_STORE, 'readonly');
      const request = transaction.objectStore(DB_STORE).get(key);
      request.onsuccess = () => {
        db.close();
        resolve(request.result);
      };
      request.onerror = () => {
        db.close();
        reject(request.error);
      };
    });
  } catch {
    return undefined;
  }
}

async function dbSet(key, value) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(DB_STORE, 'readwrite');
      transaction.objectStore(DB_STORE).put(value, key);
      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error);
      };
    });
  } catch {
    return undefined;
  }
}

async function clearAppBadgeSafe() {
  try {
    if ('clearAppBadge' in navigator) await navigator.clearAppBadge();
  } catch {}
}

function dest(lat, lon, bearing, km) {
  const earthRadius = 6371;
  const distance = km / earthRadius;
  const theta = bearing * Math.PI / 180;
  const phi = lat * Math.PI / 180;
  const lambda = lon * Math.PI / 180;
  const phi2 = Math.asin(
    Math.sin(phi) * Math.cos(distance) +
    Math.cos(phi) * Math.sin(distance) * Math.cos(theta)
  );
  const lambda2 = lambda + Math.atan2(
    Math.sin(theta) * Math.sin(distance) * Math.cos(phi),
    Math.cos(distance) - Math.sin(phi) * Math.sin(phi2)
  );
  return {
    lat: phi2 * 180 / Math.PI,
    lon: ((lambda2 * 180 / Math.PI + 540) % 360) - 180
  };
}

function points() {
  const result = [{ lat: state.pos.latitude, lon: state.pos.longitude }];
  bearings.slice(1).forEach(bearing => {
    result.push(dest(state.pos.latitude, state.pos.longitude, bearing, state.radius));
  });
  return result;
}

function nearestProbability(hourly, timestamp) {
  if (!hourly?.time?.length || !Number.isFinite(timestamp)) return null;
  let bestIndex = 0;
  let bestDiff = Infinity;
  hourly.time.forEach((time, index) => {
    const diff = Math.abs(time - timestamp);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIndex = index;
    }
  });
  return hourly.precipitation_probability?.[bestIndex] ?? null;
}

function findDryStart(series, startIndex) {
  for (let index = startIndex + 1; index <= series.time.length - DRY_CONFIRM_SLOTS; index += 1) {
    let dry = true;
    for (let offset = 0; offset < DRY_CONFIRM_SLOTS; offset += 1) {
      if (+(series.precipitation[index + offset] || 0) >= state.threshold) {
        dry = false;
        break;
      }
    }
    if (dry) return index;
  }
  return -1;
}

function analyze(data, index) {
  const series = data.minutely_15;
  if (!series?.time?.length) {
    return { index, direction: dirs[index], next: null, current: false, stop: null, data };
  }

  const now = Date.now() / 1000;
  let currentIndex = series.time.findIndex(time => time > now);
  if (currentIndex < 0) currentIndex = series.time.length - 1;
  else currentIndex = Math.max(0, currentIndex - 1);

  const currentMm = +(series.precipitation[currentIndex] || 0);
  const current = currentMm >= state.threshold;
  const dryIndex = current ? findDryStart(series, currentIndex) : -1;
  const stop = dryIndex >= 0 ? series.time[dryIndex] : null;

  let nextIndex = currentIndex;
  if (!current) {
    nextIndex = series.time.findIndex((time, itemIndex) => (
      itemIndex >= currentIndex && time >= now - 60 && +(series.precipitation[itemIndex] || 0) >= state.threshold
    ));
  }

  const next = nextIndex >= 0 ? series.time[nextIndex] : null;
  const probabilityTime = current ? series.time[currentIndex] : next;

  return {
    index,
    direction: dirs[index],
    current,
    currentMm,
    currentTime: series.time[currentIndex],
    stop,
    stopMinutes: stop ? Math.max(0, Math.round((stop * 1000 - Date.now()) / 60000)) : null,
    next,
    minutes: next ? Math.max(0, Math.round((next * 1000 - Date.now()) / 60000)) : null,
    mm: nextIndex >= 0 ? +(series.precipitation[nextIndex] || 0) : 0,
    probability: probabilityTime ? nearestProbability(data.hourly, probabilityTime) : null,
    data
  };
}

function renderDots(all, focus) {
  const positions = [[50, 50], [50, 15], [75, 25], [85, 50], [75, 75], [50, 85], [25, 75], [15, 50], [25, 25]];
  $('samples').innerHTML = positions.map(([x, y], index) => {
    const sample = all[index];
    const wet = sample?.current || sample?.next;
    const urgent = sample?.current || (focus?.index === index && focus?.minutes <= state.lead);
    const label = `${dirs[index]} ${sample?.current ? '正在下雨' : sample?.next ? `${clock(sample.next)} 可能下雨` : '無明顯降雨'}`;
    return `<button type="button" class="sample${wet ? ' wet' : ''}${urgent ? ' urgent' : ''}" style="left:${x}%;top:${y}%" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}"></button>`;
  }).join('');
}

function renderTimeline(data) {
  const series = data?.minutely_15;
  const summaryEl = $('timelineSummary');
  const detailEl = $('timelineDetail');
  if (!series?.time?.length) {
    $('timeline').textContent = '暫無資料';
    if (summaryEl) summaryEl.innerHTML = '';
    return;
  }

  const now = Date.now() / 1000;
  let currentIdx = series.time.findIndex(time => time > now);
  if (currentIdx < 0) currentIdx = Math.max(0, series.time.length - 1);
  else currentIdx = Math.max(0, currentIdx - 1);

  const ens = series._ensemble || null;
  const items = [];
  for (let i = currentIdx; i < Math.min(series.time.length, currentIdx + 12); i += 1) {
    items.push({
      time: series.time[i],
      mm: +(series.precipitation[i] || 0),
      prob: nearestProbability(data.hourly, series.time[i]),
      isNow: i === currentIdx,
      minMm: ens?.min?.[i] ?? null,
      maxMm: ens?.max?.[i] ?? null,
      agree: ens?.agree?.[i] ?? null,
      totalModels: ens?.total?.[i] ?? null
    });
  }

  const totalMm = items.reduce((sum, item) => sum + item.mm, 0);
  const peakMm = Math.max(0, ...items.map(item => item.mm));
  const probs = items.map(item => item.prob).filter(v => v !== null);
  const maxProb = probs.length ? Math.max(...probs) : null;
  const scaleMax = Math.max(0.5, state.threshold * 1.4, peakMm);
  const threshBottom = Math.min(54, Math.max(2, Math.round((state.threshold / scaleMax) * 54)));

  if (summaryEl) {
    summaryEl.innerHTML = [
      `<span class="sum-pill">3 小時累積<strong>${totalMm.toFixed(2)} mm</strong></span>`,
      `<span class="sum-pill">最高 15 分鐘<strong>${peakMm.toFixed(2)} mm</strong></span>`,
      `<span class="sum-pill">最高降雨機率<strong>${maxProb == null ? '—' : `${maxProb}%`}</strong></span>`
    ].join('');
  }

  const timelineEl = $('timeline');
  timelineEl.innerHTML = items.map((item, idx) => {
    const height = Math.max(2, Math.round((item.mm / scaleMax) * 54));
    const over = item.mm >= state.threshold;
    const classes = ['slot', item.isNow ? 'now' : '', over ? 'over-threshold' : '', idx === 0 ? 'selected' : ''].filter(Boolean).join(' ');
    const timeLabel = item.isNow ? '現在' : clock(item.time);
    return `<button type="button" class="${classes}" data-slot="${idx}" aria-label="${clock(item.time)} 預估 ${item.mm.toFixed(2)} 毫米">
      <div class="barwrap">
        <span class="thresh-line" style="bottom:${threshBottom}px" aria-hidden="true"></span>
        <div class="bar" style="height:${height}px;opacity:${item.mm > 0 ? 1 : 0.2}"></div>
      </div>
      <strong>${timeLabel}</strong>
      <span>${item.mm.toFixed(2)}</span>
    </button>`;
  }).join('');

  const showSlot = idx => {
    const item = items[idx];
    if (!item || !detailEl) return;
    timelineEl.querySelectorAll('.slot').forEach((el, i) => el.classList.toggle('selected', i === idx));
    const status = item.mm >= state.threshold
      ? `達降雨門檻（≥ ${state.threshold.toFixed(2)} mm）`
      : `低於降雨門檻（${state.threshold.toFixed(2)} mm）`;
    const probText = item.prob == null ? '' : `・降雨機率約 ${item.prob}%`;
    const ensText = item.totalModels && item.totalModels > 1
      ? `（${item.totalModels} 模式範圍 ${item.minMm.toFixed(2)}–${item.maxMm.toFixed(2)} mm・${item.agree}/${item.totalModels} 達門檻）`
      : '';
    detailEl.innerHTML = `<strong>${clock(item.time)}${item.isNow ? '（目前時段）' : ''}</strong>：預估 <strong>${item.mm.toFixed(2)} mm</strong>／15 分鐘${ensText}，${status}${probText}`;
  };

  timelineEl.querySelectorAll('.slot').forEach(btn => {
    btn.addEventListener('click', () => showSlot(+btn.dataset.slot));
  });
  if (items.length) showSlot(0);
}

async function saveBackgroundConfig() {
  if (!state.pos) return;
  await dbSet('config', {
    latitude: state.pos.latitude,
    longitude: state.pos.longitude,
    accuracy: state.pos.accuracy || null,
    label: state.pos.label || '',
    radius: state.radius,
    threshold: state.threshold,
    lead: state.lead,
    updatedAt: Date.now()
  });
}

async function showNotification(title, body, tag = 'rain-guard') {
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  const registration = state.sw || await navigator.serviceWorker?.ready;
  if (registration) {
    await registration.showNotification(title, {
      body,
      icon: './icons/rain-guard.svg',
      badge: './icons/rain-guard.svg',
      tag,
      renotify: true,
      data: { url: './' }
    });
  } else {
    new Notification(title, { body });
  }
  return true;
}

function buildAlertKey(status) {
  if (status.current) {
    const stopBucket = status.stop ? Math.round(status.stop / 900) : 'unknown';
    return `stop-${stopBucket}-${Math.round((status.currentMm || 0) * 10)}`;
  }
  const prefix = status.projected ? 'projected' : 'arrival';
  return `${prefix}-${Math.round((status.next || 0) / 900)}-${status.direction || '未明'}`;
}

async function alertWeather(status) {
  if (!status || state.pos?.cached || !notificationsGranted()) return;

  let title;
  let body;

  if (status.current) {
    title = status.stop ? `預計 ${clock(status.stop)} 左右雨停` : '目前正在下雨';
    body = status.stop
      ? `中心點目前約 ${status.currentMm.toFixed(2)} mm／15 分鐘，預估 ${status.stopMinutes} 分鐘後雨勢降到門檻以下。`
      : `中心點目前約 ${status.currentMm.toFixed(2)} mm／15 分鐘，預報時段內尚無明確雨停時間。`;
  } else {
    if (status.minutes > state.lead) return;
    if (status.projected) {
      title = `雨勢可能由${status.direction}接近`;
      body = `外圈到內圈出現合理時序，鄰近預估 ${(status.mm || 0).toFixed(2)} mm／15 分鐘（提前提示）。`;
    } else {
      title = status.minutes ? `約 ${status.minutes} 分鐘後可能下雨` : '目前可能開始下雨';
      body = `${status.direction && status.direction !== '未明' ? `${status.direction}方向，` : ''}預估 ${(status.mm || 0).toFixed(2)} mm／15 分鐘`;
    }
  }

  const key = buildAlertKey(status);
  const storedKey = await dbGet('lastAlert');
  if (key === state.lastAlert || key === storedKey) return;

  await showNotification(title, body);
  state.lastAlert = key;
  localStorage.rainGuardLastAlert = key;
  await dbSet('lastAlert', key);
  try {
    if ('setAppBadge' in navigator) await navigator.setAppBadge(1);
  } catch {}
}

function clearMetrics() {
  $('arrival').textContent = '—';
  $('direction').textContent = '—';
  $('rain').textContent = '—';
  $('prob').textContent = '—';
}

function updateCityPickerUI() {
  const activeLabel = state.pos?.manual ? state.pos.label : '';
  document.querySelectorAll('.city-chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.city === activeLabel);
  });
  const select = $('citySelect');
  if (select) select.value = activeLabel;
  const gpsBtn = $('useGps');
  if (gpsBtn) gpsBtn.classList.toggle('active', Boolean(state.pos && !state.pos.manual));
}

function initCityPicker() {
  const chipsEl = $('cityChips');
  const selectEl = $('citySelect');
  if (chipsEl) {
    chipsEl.innerHTML = TAIWAN_CITIES
      .filter(city => city.quick)
      .map(city => `<button type="button" class="city-chip" data-city="${escapeHtml(city.name)}">${escapeHtml(city.name)}</button>`)
      .join('');
    chipsEl.querySelectorAll('.city-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = TAIWAN_CITIES.find(c => c.name === btn.dataset.city);
        if (target) selectManualCity(target);
      });
    });
  }
  if (selectEl) {
    const options = TAIWAN_CITIES.map(city => `<option value="${escapeHtml(city.name)}">${escapeHtml(city.name)}</option>`).join('');
    selectEl.innerHTML = `<option value="">選擇縣市／地區…</option>${options}`;
    selectEl.addEventListener('change', () => {
      const target = TAIWAN_CITIES.find(c => c.name === selectEl.value);
      if (target) selectManualCity(target);
    });
  }
  const gpsBtn = $('useGps');
  if (gpsBtn) {
    gpsBtn.addEventListener('click', () => {
      state.manualLocation = null;
      localStorage.removeItem('rainGuardManualLocation');
      start(false);
    });
  }
}

async function selectManualCity(city) {
  if (state.watch !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(state.watch);
    state.watch = null;
  }
  const manual = {
    latitude: city.lat,
    longitude: city.lon,
    accuracy: 50,
    manual: true,
    label: city.name,
    timestamp: Date.now()
  };
  state.pos = manual;
  state.manualLocation = manual;
  localStorage.rainGuardManualLocation = JSON.stringify(manual);
  $('position').textContent = `${city.name}（${city.lat.toFixed(4)}, ${city.lon.toFixed(4)}・手動座標）`;
  setLocationChip(`手動：${city.name}`, true);
  setState('locationState', `手動：${city.name}`, 'on');
  updateCityPickerUI();
  scheduleRefresh();
  await saveBackgroundConfig();
  forecast();
}

async function forecast(silent = false) {
  if (!state.pos) return;
  if (!silent) message('正在更新降雨預報…');
  setLoading(true);
  try {
    const samples = points();
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', samples.map(point => point.lat.toFixed(5)).join(','));
    url.searchParams.set('longitude', samples.map(point => point.lon.toFixed(5)).join(','));
    url.searchParams.set('minutely_15', 'precipitation,weather_code');
    url.searchParams.set('hourly', 'precipitation_probability');
    url.searchParams.set('forecast_days', '2');
    url.searchParams.set('timeformat', 'unixtime');
    url.searchParams.set('timezone', 'auto');

    const response = await fetch(url);
    if (!response.ok) throw new Error(`氣象服務回應 ${response.status}`);
    const raw = await response.json();
    const sets = Array.isArray(raw) ? raw : [raw];
    const all = sets.map(analyze);
    const center = all[0];
    const upcoming = all.filter(item => !item.current && item.next).sort((a, b) => a.next - b.next)[0];
    renderDots(all, center?.current ? center : upcoming);
    renderTimeline(center?.data);
    $('updated').textContent = `更新於 ${new Date().toLocaleTimeString('zh-TW', { hour12: false })}`;
    await saveBackgroundConfig();
    if (!silent) message('偵測完成；頁面開啟時每 5 分鐘更新。');
  } catch (error) {
    $('dot').className = 'dot danger';
    $('headline').textContent = '預報取得失敗';
    $('sub').textContent = '請檢查網路後再試一次。';
    message(error.message || '未知錯誤', true);
  } finally {
    setLoading(false);
  }
}

async function got(position) {
  const old = state.pos;
  state.pos = {
    latitude: position.coords.latitude,
    longitude: position.coords.longitude,
    accuracy: Math.round(position.coords.accuracy || 9999),
    manual: false,
    timestamp: position.timestamp || Date.now()
  };
  $('position').textContent = `${state.pos.latitude.toFixed(4)}, ${state.pos.longitude.toFixed(4)}（精度約 ${state.pos.accuracy} m）`;
  setLocationChip('GPS 定位', false);
  setState('locationState', '已開啟', 'on');
  updateCityPickerUI();
  await saveBackgroundConfig();
  if (!old || old.manual || Math.hypot(old.latitude - state.pos.latitude, old.longitude - state.pos.longitude) > 0.0045) {
    forecast();
  }
}

function positionError(error) {
  const messages = {
    1: '位置權限被拒絕，可直接點選上方城市查看預報，或到瀏覽器設定允許定位。',
    2: '目前無法判定位置，請確認定位服務已開啟，或直接選擇上方城市。',
    3: '取得位置逾時，請再試一次或選擇上方城市。'
  };
  message(messages[error.code] || '取得位置失敗。', true);
  if (state.pos?.cached) {
    setLocationChip('上次位置・GPS 未更新', false);
  }
  if (!state.pos) {
    $('headline').textContent = '請選擇觀測地點';
    $('sub').textContent = '無法自動取得 GPS 位置，直接點選下方常用城市即可開始 17 點降雨偵測。';
    $('position').textContent = '等待定位或手動選取城市';
    setLocationChip('未定位', false);
  }
  setState('locationState', error.code === 1 ? '已拒絕' : '取得失敗', 'off');
  updateCityPickerUI();
}

function start(automatic = false) {
  if (!navigator.geolocation) return positionError({ code: 2 });
  message(automatic ? '正在自動取得位置…' : '正在重新取得位置…');
  setLocationChip('定位中…', false);
  if (state.watch !== null) navigator.geolocation.clearWatch(state.watch);
  state.watch = navigator.geolocation.watchPosition(got, positionError, {
    enableHighAccuracy: true,
    maximumAge: 60000,
    timeout: 20000
  });
  scheduleRefresh();
  $('start').textContent = '重新定位';
}

async function registerBackgroundCheck() {
  if (!state.sw) return 'unsupported';
  try {
    if ('periodicSync' in state.sw) {
      await state.sw.periodicSync.register(BG_TAG, { minInterval: 15 * 60 * 1000 });
      return 'periodic';
    }
    if ('sync' in state.sw) {
      await state.sw.sync.register(BG_TAG);
      return 'once';
    }
    return 'unsupported';
  } catch (error) {
    console.warn(error);
    return 'blocked';
  }
}

function updatePermissionUI(mode) {
  if (!('Notification' in window)) {
    setState('notificationState', '不支援', 'off');
    setState('backgroundState', '不支援', 'off');
    return;
  }

  if (Notification.permission === 'granted') {
    setState('notificationState', '已開啟', 'on');
    $('notify').textContent = '背景通知已授權';
  } else if (Notification.permission === 'denied') {
    setState('notificationState', '已拒絕', 'off');
    $('notify').textContent = '通知已被封鎖';
  } else {
    setState('notificationState', '尚未授權', 'wait');
  }

  if (mode === 'periodic') setState('backgroundState', '定期檢查已註冊', 'on');
  else if (mode === 'once') setState('backgroundState', '支援單次同步', 'wait');
  else if (mode === 'blocked') setState('backgroundState', '系統未允許', 'off');
  else if (isIOS) setState('backgroundState', isStandalone ? '需雲端推播' : '請先加到主畫面', 'wait');
  else setState('backgroundState', '前景通知', 'wait');

  if (isIOS && !isStandalone) {
    $('permissionHelp').textContent = 'iPhone：請先在 Safari 按分享 → 加入主畫面，再從主畫面開啟雨境並按「啟用背景通知」。';
  } else if (isIOS) {
    $('permissionHelp').textContent = 'iPhone 已以主畫面 App 開啟。真正關閉 App 後仍能收到通知，需要後續接上 Web Push 伺服器；目前會在 App 開啟時通知。';
  } else {
    $('permissionHelp').textContent = '支援 Periodic Background Sync 的瀏覽器會以最後已知位置做背景檢查；系統可能延後或限制執行頻率。';
  }
}

async function enableNotifications() {
  if (!('Notification' in window)) return message('此瀏覽器不支援通知。', true);
  if (isIOS && !isStandalone) {
    updatePermissionUI();
    return message('iPhone 請先把網站加入主畫面，再從主畫面開啟。', true);
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    updatePermissionUI();
    return message('通知權限未開啟；若已拒絕，請到系統設定解除封鎖。', true);
  }

  localStorage.rainGuardNotifications = '1';
  await saveBackgroundConfig();
  const mode = await registerBackgroundCheck();
  updatePermissionUI(mode);
  await showNotification(
    '雨境通知已啟用',
    mode === 'periodic' ? '已註冊最佳可用的背景降雨檢查。' : '頁面開啟時會依設定發出降雨預警。',
    'rain-guard-test'
  );
  message(mode === 'periodic'
    ? '背景檢查已註冊；實際執行頻率由系統決定。'
    : '通知已開啟；此裝置未提供可靠的定期背景同步。');
}

async function testNotification() {
  if (!('Notification' in window) || Notification.permission !== 'granted') return enableNotifications();
  await showNotification('雨境測試通知', '通知功能正常。若目前正在下雨，會改為顯示預估雨停時間。', 'rain-guard-test');
  message('測試通知已送出。');
}

function formatKmShort(km) {
  return Number.isInteger(km) ? `${km}k` : `${km.toFixed(1)}k`;
}

function sync() {
  state.autoLocate = localStorage.rainGuardAutoLocate !== '0';
  $('autoLocate').checked = state.autoLocate;
  $('radius').value = state.radius;
  $('threshold').value = state.threshold;
  $('lead').value = state.lead;
  $('radiusText').textContent = `${state.radius} km`;
  $('badge').textContent = `半徑 ${state.radius} km・17 點`;
  $('thresholdText').textContent = `${state.threshold.toFixed(2)} mm / 15 分鐘`;
  $('leadText').textContent = `${state.lead} 分鐘`;
  const innerEl = $('ringInnerLabel');
  const outerEl = $('ringOuterLabel');
  if (innerEl) innerEl.textContent = formatKmShort(Math.max(0.5, state.radius * 0.5));
  if (outerEl) outerEl.textContent = formatKmShort(state.radius);
}

[['radius', 'radius', 'rainGuardRadius'], ['threshold', 'threshold', 'rainGuardThreshold'], ['lead', 'lead', 'rainGuardLead']]
  .forEach(([id, key, store]) => {
    $(id).addEventListener('input', event => {
      state[key] = +event.target.value;
      localStorage[store] = state[key];
      sync();
      if (key === 'radius' && typeof window.refreshRadarOverlay === 'function') window.refreshRadarOverlay();
      if (key === 'threshold' && state.lastData) renderTimeline(state.lastData);
    });
    $(id).addEventListener('change', async () => {
      await saveBackgroundConfig();
      if (!state.pos) return;
      // Only a radius change moves the 17 sample points; threshold/lead re-use the last data.
      if (key === 'radius' || typeof window.reevaluateForecast !== 'function') forecast();
      else window.reevaluateForecast();
    });
  });

$('autoLocate').addEventListener('change', event => {
  state.autoLocate = event.target.checked;
  localStorage.rainGuardAutoLocate = state.autoLocate ? '1' : '0';
  message(state.autoLocate ? '下次開啟會自動定位。' : '已關閉自動定位。');
});

$('start').onclick = () => {
  state.manualLocation = null;
  localStorage.removeItem('rainGuardManualLocation');
  start(false);
};
$('refresh').onclick = () => forecast();
if ($('topRefresh')) $('topRefresh').onclick = () => forecast();
$('refreshSettings').onclick = () => forecast();
$('notify').onclick = enableNotifications;
$('testNotify').onclick = testNotification;

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    if (state.pos) {
      const stale = !state.lastSuccessAt || Date.now() - state.lastSuccessAt > STALE_MS;
      if (stale && !state.inFlight) forecast(true);
    }
    else if (state.autoLocate && !state.manualLocation && state.watch === null) start(true);
  } else {
    try {
      await saveBackgroundConfig();
      if (state.sw && 'sync' in state.sw) await state.sw.sync.register(BG_TAG);
    } catch {}
  }
});

window.addEventListener('online', () => {
  if (state.pos) forecast(true);
});

function initRadarToggle() {
  const btn = $('toggleRadarEcho');
  const canvas = $('radarCanvas');
  if (!btn || !canvas) return;
  let visible = localStorage.rainGuardShowRadar !== '0';
  const apply = () => {
    canvas.classList.toggle('hidden-echo', !visible);
    btn.classList.toggle('active', visible);
    btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
  };
  apply();
  btn.addEventListener('click', () => {
    visible = !visible;
    localStorage.rainGuardShowRadar = visible ? '1' : '0';
    apply();
  });
}

function initRadarVisibility() {
  const radar = document.querySelector('.radar');
  if (!radar || !('IntersectionObserver' in window)) return;
  new IntersectionObserver(entries => {
    entries.forEach(entry => radar.classList.toggle('offscreen', !entry.isIntersecting));
  }).observe(radar);
}

// Show a forecast for the last GPS fix right away while a fresh fix is acquired.
async function restoreLastKnownPosition() {
  const cfg = await dbGet('config');
  if (!cfg || cfg.label || !Number.isFinite(cfg.latitude) || !Number.isFinite(cfg.longitude)) return false;
  const fixedAt = cfg.fixedAt || cfg.updatedAt || 0;
  const age = Date.now() - fixedAt;
  if (!(age >= 0 && age < LAST_KNOWN_MAX_AGE) || state.pos) return false;
  state.pos = {
    latitude: cfg.latitude,
    longitude: cfg.longitude,
    accuracy: Math.round(cfg.accuracy || 100),
    manual: false,
    cached: true,
    timestamp: fixedAt
  };
  setLocationChip('上次位置・GPS 更新中', false);
  updateCityPickerUI();
  forecast(true);
  return true;
}

async function boot() {
  initCityPicker();
  initRadarToggle();
  initRadarVisibility();
  sync();
  const savedKey = await dbGet('lastAlert');
  if (savedKey) state.lastAlert = savedKey;

  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.register('./sw-v2.js', {
        scope: './',
        updateViaCache: 'none'
      });
      reg?.update?.().catch(() => {});
      state.sw = await navigator.serviceWorker.ready;
    } catch (error) {
      console.warn(error);
    }
  }

  updatePermissionUI();
  if ('Notification' in window && Notification.permission === 'granted') {
    const mode = await registerBackgroundCheck();
    updatePermissionUI(mode);
  }

  if (state.manualLocation) {
    const saved = state.manualLocation;
    state.pos = saved;
    $('position').textContent = `${saved.label}（${saved.latitude.toFixed(4)}, ${saved.longitude.toFixed(4)}・手動座標）`;
    setLocationChip(`手動：${saved.label}`, true);
    setState('locationState', `手動：${saved.label}`, 'on');
    updateCityPickerUI();
    scheduleRefresh();
    forecast();
    return;
  }

  if (state.autoLocate) {
    await restoreLastKnownPosition();
    setTimeout(() => start(true), 120);
  } else {
    $('headline').textContent = '自動定位已關閉';
    $('sub').textContent = '按「重新定位」或直接點選下方常用城市開始偵測。';
    $('position').textContent = '等待手動定位';
    setLocationChip('手動待選', false);
    updateCityPickerUI();
  }
}

document.addEventListener('DOMContentLoaded', boot);
