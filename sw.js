/* My Tomato · Service Worker
 * 缓存策略：
 * - 页面导航：网络优先，离线时返回缓存首页
 * - 同源静态资源：缓存优先
 * - 非 GET、跨域请求：不拦截
 */

const CACHE = 'mytomato-r2';
const CACHE_PREFIX = 'mytomato-';

const CORE = [
  './',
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
    event.respondWith(
      (async () => {
        try {
          return await fetch(request);
        } catch (error) {
          const cache = await caches.open(CACHE);

          const cachedPage = await cache.match(
            request,
            { ignoreSearch: true }
          );

          if (cachedPage) {
            return cachedPage;
          }

          const indexPage = await cache.match(
            './index.html',
            { ignoreSearch: true }
          );

          if (indexPage) {
            return indexPage;
          }

          const rootPage = await cache.match(
            './',
            { ignoreSearch: true }
          );

          if (rootPage) {
            return rootPage;
          }

          return new Response(
            'My Tomato 暂时无法加载，请检查是否已完成首次联网访问。',
            {
              status: 503,
              headers: {
                'Content-Type': 'text/plain; charset=utf-8'
              }
            }
          );
        }
      })()
    );

    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);

      const cached = await cache.match(request);

      if (cached) {
        return cached;
      }

      const response = await fetch(request);

      if (
        response &&
        response.ok &&
        response.type === 'basic'
      ) {
        await cache.put(
          request,
          response.clone()
        ).catch(error => {
          console.warn(
            '[My Tomato] Cache update failed:',
            error
          );
        });
      }

      return response;
    })()
  );
});