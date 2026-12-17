'use strict';

const CACHE_PREFIX = 'rain-guard-';
const CACHE = `${CACHE_PREFIX}v9`;
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './compass.css',
  './app.js',
  './cwa-live.js',
  './precision.js',
  './compass.js',
  './manifest.webmanifest',
  './icons/rain-guard.svg',
  './icons/rain-guard-180.png',
  './icons/rain-guard-192.png'
];
const NETWORK_TIMEOUT_MS = 4000;
const BG_MODELS = [
  { id: 'jma_msm', weight: 0.38 },
  { id: 'ecmwf_ifs', weight: 0.30 },
  { id: 'icon_seamless', weight: 0.18 },
  { id: 'gfs_seamless', weight: 0.14 }
];
const DB_NAME = 'rain-guard-db';
const DB_STORE = 'kv';
const BG_TAG = 'rain-guard-check';
const DIRS = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
const BEARINGS = [0, 45, 90, 135, 180, 225, 270, 315];
const WET_CONFIRM_SLOTS = 2;
const DRY_CONFIRM_SLOTS = 3;

function isTyphoonPath(pathname) {
  return (
    pathname.endsWith('/typhoon.html') ||
    pathname.endsWith('/typhoon-sw.js') ||
    pathname.endsWith('/typhoon.webmanifest') ||
    pathname.endsWith('/typhoon-version.json') ||
    pathname.includes('/icons/typhoon-') ||
    pathname.includes('/data/')
  );
}

function cleanCacheKey(url) {
  return `${url.origin}${url.pathname}`;
}

async function matchCached(request, cacheKey) {
  return await caches.match(request) ||
    await caches.match(cacheKey, { ignoreSearch: true }) ||
    await caches.match(request, { ignoreSearch: true });
}

// Network first, but on a weak signal fall back to the cached copy after a few seconds
// (the network response still refreshes the cache in the background).
async function networkFirst(event, request, cacheKey) {
  const network = fetch(request, { cache: 'no-cache' }).then(async fresh => {
    if (fresh && fresh.ok && fresh.type === 'basic') {
      const cache = await caches.open(CACHE);
      await cache.put(cacheKey, fresh.clone()).catch(() => {});
    }
    return fresh;
  });
  try {
    const first = await Promise.race([
      network,
      new Promise(resolve => setTimeout(() => resolve(null), NETWORK_TIMEOUT_MS))
    ]);
    if (first) return first;
    const cached = await matchCached(request, cacheKey);
    if (cached) {
      event.waitUntil(network.catch(() => {}));
      return cached;
    }
    return await network;
  } catch (error) {
    const cached = await matchCached(request, cacheKey);
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request, cacheKey) {
  const cached = await caches.match(cacheKey, { ignoreSearch: true }) ||
    await caches.match(request, { ignoreSearch: true });
  if (cached) return cached;
  const fresh = await fetch(request);
  if (fresh && fresh.ok && fresh.type === 'basic') {
    const cache = await caches.open(CACHE);
    cache.put(cacheKey, fresh.clone()).catch(() => {});
  }
  return fresh;
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(ASSETS))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(Promise.all([
    caches.keys().then(keys => Promise.all(
      keys
        .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE)
        .map(key => caches.delete(key))
    )),
    self.clients.claim()
  ]));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isTyphoonPath(url.pathname)) return;
  if (url.pathname.endsWith('/sw.js') || url.pathname.endsWith('/sw-v2.js')) return;

  if (request.mode === 'navigate') {
    const isRainGuardNav = url.pathname.endsWith('/') || url.pathname.endsWith('/index.html');
    if (!isRainGuardNav) return;
    event.respondWith(
      networkFirst(event, request, './index.html').catch(() => caches.match('./index.html'))
    );
    return;
  }

  const key = url.search ? request.url : cleanCacheKey(url);
  if (url.pathname.endsWith('.svg') || url.pathname.endsWith('.png') || url.pathname.endsWith('.webp')) {
    event.respondWith(cacheFirst(request, key));
    return;
  }

  event.respondWith(networkFirst(event, request, key));
});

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
  const db = await openDB();
  return new Promise((resolve, reject) => {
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
}

async function dbSet(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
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

function points(config) {
  const result = [{ id: 'center', direction: '中心', ring: 0, distance: 0, lat: config.latitude, lon: config.longitude }];
  [0.5, 1].forEach(ring => {
    BEARINGS.forEach((bearing, index) => {
      const distance = Math.max(0.5, config.radius * ring);
      result.push({
        id: `${ring}-${bearing}`,
        direction: DIRS[index],
        ring,
        distance,
        ...dest(config.latitude, config.longitude, bearing, distance)
      });
    });
  });
  return result;
}

function clock(timestamp) {
  return new Intl.DateTimeFormat('zh-TW', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(timestamp * 1000));
}

function precipitationAt(series, index) {
  return +(series?.precipitation?.[index] || 0);
}

function currentSlotIndex(series, now) {
  const index = series.time.findIndex(time => time > now);
  if (index < 0) return series.time.length - 1;
  return Math.max(0, index - 1);
}

function sustainedWet(series, index, threshold) {
  if (index < 0 || precipitationAt(series, index) < threshold) return false;
  const values = [0, 1, 2].map(offset => precipitationAt(series, index + offset));
  return values.filter(value => value >= threshold).length >= WET_CONFIRM_SLOTS ||
    Math.max(...values, 0) >= Math.max(0.5, threshold * 3);
}

function findWetStart(series, startIndex, threshold) {
  for (let index = startIndex; index < series.time.length; index += 1) {
    if (sustainedWet(series, index, threshold)) return index;
  }
  return -1;
}

function findDryStart(series, startIndex, threshold) {
  const dryThreshold = Math.max(0.02, threshold * 0.6);
  for (let index = startIndex + 1; index <= series.time.length - DRY_CONFIRM_SLOTS; index += 1) {
    let dry = true;
    for (let offset = 0; offset < DRY_CONFIRM_SLOTS; offset += 1) {
      if (precipitationAt(series, index + offset) >= dryThreshold) {
        dry = false;
        break;
      }
    }
    if (dry) return index;
  }
  return -1;
}

function analyze(data, meta, threshold, now) {
  const series = data?.minutely_15;
  if (!series?.time?.length) return { ...meta, current: false, next: null };
  const currentIndex = currentSlotIndex(series, now);
  const currentMm = precipitationAt(series, currentIndex);
  const current = currentMm >= threshold;
  const nextIndex = current ? currentIndex : findWetStart(series, currentIndex, threshold);
  return {
    ...meta,
    current,
    currentMm,
    currentTime: series.time[currentIndex],
    next: nextIndex >= 0 ? series.time[nextIndex] : null,
    mm: nextIndex >= 0 ? precipitationAt(series, nextIndex) : 0,
    series,
    currentIndex
  };
}

function directionTrend(all, centerTime = null) {
  const candidates = [];
  DIRS.forEach(direction => {
    const inner = all.find(item => item.direction === direction && item.ring === 0.5);
    const outer = all.find(item => item.direction === direction && item.ring === 1);
    if (!inner || !outer) return;
    const outerTime = outer.current ? outer.currentTime : outer.next;
    const innerTime = inner.current ? inner.currentTime : inner.next;
    if (!outerTime || !innerTime) return;
    const deltaSeconds = innerTime - outerTime;
    if (deltaSeconds < 5 * 60 || deltaSeconds > 120 * 60) return;
    const speedKmh = (outer.distance - inner.distance) / (deltaSeconds / 3600);
    if (speedKmh < 1 || speedKmh > 100) return;
    const projected = innerTime + (inner.distance / speedKmh) * 3600;
    if (centerTime && Math.abs(projected - centerTime) > 45 * 60) return;
    candidates.push({ direction, projected, inner, outer });
  });
  return candidates.sort((a, b) => a.projected - b.projected)[0] || null;
}

async function notifyOnce(key, title, body) {
  const last = await dbGet('lastAlert');
  if (key === last) return;
  await self.registration.showNotification(title, {
    body,
    icon: './icons/rain-guard.svg',
    badge: './icons/rain-guard.svg',
    tag: 'rain-guard',
    renotify: true,
    data: { url: './' }
  });
  await dbSet('lastAlert', key);
}

async function backgroundRainCheck() {
  try {
    const config = await dbGet('config');
    if (!config || Date.now() - config.updatedAt > 24 * 60 * 60 * 1000) return;

    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', config.latitude.toFixed(5));
    url.searchParams.set('longitude', config.longitude.toFixed(5));
    url.searchParams.set('minutely_15', 'precipitation');
    url.searchParams.set('models', BG_MODELS.map(m => m.id).join(','));
    url.searchParams.set('forecast_minutely_15', '24');
    url.searchParams.set('past_minutely_15', '1');
    url.searchParams.set('timeformat', 'unixtime');
    url.searchParams.set('timezone', 'auto');
    url.searchParams.set('cell_selection', 'nearest');

    const response = await fetch(url);
    if (!response.ok) return;
    const raw = await response.json();
    const m15 = raw?.minutely_15;
    if (!m15?.time?.length) return;

    await dbSet('lastBgCheckAt', Date.now());
    const now = Date.now() / 1000;
    const precipitation = [];
    const agree = [];
    const total = [];
    for (let i = 0; i < m15.time.length; i += 1) {
      let sum = 0;
      let wSum = 0;
      let hit = 0;
      let cnt = 0;
      for (const m of BG_MODELS) {
        const v = m15[`precipitation_${m.id}`]?.[i];
        if (typeof v === 'number' && Number.isFinite(v)) {
          sum += v * m.weight;
          wSum += m.weight;
          cnt += 1;
          if (v >= config.threshold) hit += 1;
        }
      }
      precipitation.push(wSum > 0 ? sum / wSum : 0);
      agree.push(hit);
      total.push(cnt || 1);
    }

    const series = { time: m15.time, precipitation };
    const currentIndex = currentSlotIndex(series, now);
    const currentMm = precipitationAt(series, currentIndex);

    if (currentMm >= config.threshold && (agree[currentIndex] >= 2 || total[currentIndex] === 1)) {
      const dryIndex = findDryStart(series, currentIndex, config.threshold);
      const stop = dryIndex >= 0 ? series.time[dryIndex] : null;
      const stopMinutes = stop ? Math.max(0, Math.round((stop * 1000 - Date.now()) / 60000)) : null;
      const key = `stop-${stop ? Math.round(stop / 900) : 'unknown'}-${Math.round(currentMm * 10)}`;
      await notifyOnce(
        key,
        stop ? `預計 ${clock(stop)} 左右雨停` : '目前正在下雨',
        stop
          ? `${agree[currentIndex]}/${total[currentIndex]} 模式共識，目前約 ${currentMm.toFixed(2)} mm／15 分鐘，預估約 ${stopMinutes} 分鐘後轉乾。`
          : `${agree[currentIndex]}/${total[currentIndex]} 模式共識，目前約 ${currentMm.toFixed(2)} mm／15 分鐘，暫無穩定雨停訊號。`
      );
      return;
    }

    const nextIndex = findWetStart(series, currentIndex, config.threshold);
    if (nextIndex < 0) return;
    if (total[nextIndex] >= 3 && agree[nextIndex] < 2) return;
    const nextTs = series.time[nextIndex];
    const minutes = Math.max(0, Math.round((nextTs * 1000 - Date.now()) / 60000));
    if (minutes > config.lead) return;
    const key = `arrival-${Math.round(nextTs / 900)}-未明`;
    await notifyOnce(
      key,
      minutes ? `約 ${minutes} 分鐘後可能下雨` : '目前可能開始下雨',
      `${agree[nextIndex]}/${total[nextIndex]} 模式共識，系集預估 ${precipitation[nextIndex].toFixed(2)} mm／15 分鐘（背景使用最後已知位置）。`
    );
  } catch (error) {
    console.warn('backgroundRainCheck failed:', error);
  }
}

self.addEventListener('periodicsync', event => {
  if (event.tag === BG_TAG) event.waitUntil(backgroundRainCheck());
});

self.addEventListener('sync', event => {
  if (event.tag === BG_TAG) event.waitUntil(backgroundRainCheck());
});

self.addEventListener('push', event => {
  let data = {};
  try {
    data = event.data?.json() || {};
  } catch {
    data = { body: event.data?.text() || '偵測到新的降雨資訊。' };
  }
  event.waitUntil(self.registration.showNotification(data.title || '雨境降雨預警', {
    body: data.body || '請開啟雨境查看最新預報。',
    icon: './icons/rain-guard.svg',
    badge: './icons/rain-guard.svg',
    tag: data.tag || 'rain-guard-push',
    data: { url: data.url || './' }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = event.notification.data?.url || './';
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const client of list) {
      if ('focus' in client) {
        client.navigate?.(url);
        return client.focus();
      }
    }
    return clients.openWindow(url);
  }));
});

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});
