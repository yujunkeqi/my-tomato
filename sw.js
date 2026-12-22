/* My Tomato · Service Worker
   策略：
   - 页面导航（打开/刷新）→ 网络优先，保证永远拿到最新 index.html，离线时回退缓存
   - 其它同源静态资源（manifest / 图标）→ 缓存优先
   - 不缓存：非 GET、跨域请求
   发版：直接替换 index.html 即可（导航是网络优先，不会卡在旧版）；
        若要强制刷新图标缓存，把 CACHE 版本号从 r1 改成 r2。 */

const CACHE = 'mytomato-r1';
const CORE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './maskable-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(CORE))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  // 1) 导航请求：网络优先 → 离线回退缓存
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await fetch(req);
        if (res && res.ok) {
          cache.put('./index.html', res.clone()).catch(() => {});
          return res;
        }
        throw new Error('bad response');
      } catch (err) {
        return (await cache.match('./index.html'))
          || (await cache.match('./'))
          || Response.error();
      }
    })());
    return;
  }

  // 2) 静态资源：缓存优先 → 网络补充
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === 'basic') {
        cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    } catch (err) {
      return Response.error();
    }
  })());
});
