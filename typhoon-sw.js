'use strict';

const CACHE_PREFIX = 'typhoon-pwa-';
const CACHE_NAME = `${CACHE_PREFIX}v3`;
const CORE = [
  './typhoon.html',
  './typhoon.webmanifest',
  './icons/typhoon-eye.svg',
  './typhoon-version.json'
];

function cleanKey(url) {
  return `${url.origin}${url.pathname}`;
}

async function networkFirst(request, key) {
  try {
    const fresh = await fetch(request, { cache: 'no-store' });
    if (fresh && fresh.ok && fresh.type === 'basic') {
      const cache = await caches.open(CACHE_NAME);
      cache.put(key, fresh.clone()).catch(() => {});
    }
    return fresh;
  } catch (error) {
    const cached = await caches.match(key, { ignoreSearch: true }) ||
      await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request, key) {
  const cached = await caches.match(key, { ignoreSearch: true }) ||
    await caches.match(request, { ignoreSearch: true });
  if (cached) return cached;
  const fresh = await fetch(request);
  if (fresh && fresh.ok && fresh.type === 'basic') {
    const cache = await caches.open(CACHE_NAME);
    cache.put(key, fresh.clone()).catch(() => {});
  }
  return fresh;
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(CORE))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const pathname = url.pathname;
  const key = cleanKey(url);

  if (
    pathname.endsWith('/typhoon.html') ||
    pathname.endsWith('/data/typhoon-dashboard.json') ||
    pathname.endsWith('/typhoon-version.json') ||
    pathname.endsWith('/typhoon.webmanifest')
  ) {
    event.respondWith(networkFirst(request, key));
    return;
  }

  if (pathname.includes('/icons/typhoon-')) {
    event.respondWith(cacheFirst(request, key));
  }
});

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});
