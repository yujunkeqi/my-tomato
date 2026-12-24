/* My Tomato · Service Worker
 * 缓存策略：
 * - 页面导航：带超时网络优先，成功且 ok 时写入缓存；非 ok / 超时 / 断网回退缓存首页
 * - manifest：网络优先（避免名称/图标/启动方式被缓存优先长期冻结）
 * - 其他同源静态资源：stale-while-revalidate（先给缓存，后台更新）
 * - 非 GET、跨域请求：不拦截
 */

const CACHE = 'mytomato-r4';
const NETWORK_TIMEOUT_MS = 3000;
const CACHE_PREFIX = 'mytomato-';

/* 只预缓存 './index.html' 一个入口：'./' 与它同为首页，重复缓存等于把
   约 496KB 的单文件存两份。导航回退统一读 './index.html'（P2-3）。 */
const CORE = [
  './index.html',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './maskable-512.png'
];

function wrapInstallError(error) {
  const wrapped = new Error(
    `My Tomato Service Worker installation failed: ${
      error?.message || error
    }`
  );

  wrapped.cause = error;

  if (error?.stack) {
    wrapped.stack += '\nCaused by:\n' + error.stack;
  }

  return wrapped;
}

async function verifyPrecache(cache) {
  for (const url of CORE) {
    const response = await cache.match(url);

    if (!response) {
      throw new Error(`Precache verification failed: ${url}`);
    }
  }
}

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(CACHE);

        await cache.addAll(CORE);
        await verifyPrecache(cache);

        await self.skipWaiting();
      } catch (error) {
        console.error(
          '[My Tomato] Service Worker installation failed:',
          error
        );

        throw wrapInstallError(error);
      }
    })()
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();

      const oldCaches = keys.filter(
        key =>
          key.startsWith(CACHE_PREFIX) &&
          key !== CACHE
      );

      await Promise.all(
        oldCaches.map(key => caches.delete(key))
      );

      await self.clients.claim();
    })()
  );
});

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('network timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function matchFirst(cache, keys, request) {
  if (request) {
    const byRequest = await cache.match(request, { ignoreSearch: true });
    if (byRequest) return byRequest;
  }
  for (const key of keys) {
    const hit = await cache.match(key, { ignoreSearch: true });
    if (hit) return hit;
  }
  return null;
}

async function putAll(cache, keys, response) {
  for (const key of keys) {
    try {
      await cache.put(key, response.clone());
    } catch (error) {
      console.warn('[My Tomato] Cache update failed:', error);
    }
  }
}

/* 网络优先：只有 ok 响应才写缓存；非 ok / 超时 / 断网时只要有缓存就回退缓存，
   避免服务器 404/500 或弱网把可用旧版挡在门外（P1-8/P1-9）。
   没有缓存时不设超时，宁可等网络也不能把首访误判为失败。 */
async function networkFirst(request, cacheKeys, event) {
  const cache = await caches.open(CACHE);
  const cached = await matchFirst(cache, cacheKeys, request);

  let response = null;
  const networkPromise = fetch(request);
  try {
    response = cached
      ? await withTimeout(networkPromise, NETWORK_TIMEOUT_MS)
      : await networkPromise;
  } catch (error) {
    if (cached) {
      // 弱网超时先回缓存，但原请求成功后仍后台写回，下次打开即新版
      if (event && typeof event.waitUntil === 'function') {
        event.waitUntil(networkPromise.then(async late => {
          if (late && late.ok) await putAll(cache, cacheKeys, late);
        }).catch(() => {}));
      }
      return cached;
    }
    return new Response(
      'My Tomato 暂时无法加载，请检查是否已完成首次联网访问。',
      {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      }
    );
  }

  if (response && response.ok) {
    await putAll(cache, cacheKeys, response);
    return response;
  }

  // 服务器返回错误页时优先用可用缓存；无缓存才把错误原样交给浏览器
  return cached || response;
}

self.addEventListener('fetch', event => {
  const request = event.request;

  if (request.method !== 'GET') {
    return;
  }

  const url = new URL(request.url);

  if (url.origin !== self.location.origin) {
    return;
  }

  if (request.mode === 'navigate') {
    // 只接管首页导航：同目录其他页面不得覆盖首页离线缓存
    const isHome = url.pathname.endsWith('/') || url.pathname.endsWith('/index.html');
    if (!isHome) return;
    event.respondWith(
      networkFirst(request, ['./index.html'], event)
    );
    return;
  }

  const isManifest =
    request.destination === 'manifest' ||
    url.pathname.endsWith('/manifest.webmanifest');

  if (isManifest) {
    event.respondWith(
      networkFirst(request, ['./manifest.webmanifest'], event)
    );
    return;
  }

  // 其他静态资源 stale-while-revalidate：先返回缓存保证离线/速度，
  // 后台拉新版写回缓存，图标等资源不再被 cache-first 长期冻结（P1-9）。
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(request);

      const network = fetch(request).then(async response => {
        if (response && response.ok && response.type === 'basic') {
          await cache.put(request, response.clone()).catch(error => {
            console.warn('[My Tomato] Cache update failed:', error);
          });
        }
        return response;
      });

      if (cached) {
        event.waitUntil(network.catch(() => {}));
        return cached;
      }

      return network;
    })()
  );
});
