const CACHE_NAME = 'michufit-cloud-v142';
const ASSETS = ['./', './index.html', './privacidad.html', './terminos.html', './eliminar-cuenta.html', './manifest.json', './icon.svg', './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png'];

function buildOfflineFallbackResponse() {
  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>Michu Fit — Sin conexión</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:system-ui,-apple-system,sans-serif;background:linear-gradient(160deg,#0b1215,#112026);color:#f1f5f9;text-align:center;}
    .card{max-width:360px;width:100%;background:#16242a;border:1px solid rgba(20,189,142,0.35);border-radius:20px;padding:28px 22px;box-shadow:0 16px 40px rgba(0,0,0,0.4);}
    .ico{font-size:3.2rem;margin-bottom:10px;}
    h1{margin:0 0 8px;font-size:1.25rem;color:#20c997;}
    p{margin:0 0 20px;font-size:0.9rem;color:#94a3b8;line-height:1.45;}
    button{width:100%;padding:12px 16px;border-radius:12px;border:none;background:#14bd8e;color:#052018;font-weight:800;font-size:0.95rem;cursor:pointer;}
  </style>
</head>
<body>
  <div class="card">
    <div class="ico">🐱📡</div>
    <h1>Sin conexión a internet</h1>
    <p>No pudimos conectar con Michu Fit en este momento. Verificá tu Wi-Fi o datos móviles y volvé a intentar.</p>
    <button onclick="location.reload()">🔄 Reintentar conexión</button>
  </div>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

async function findCachedAppShell(request, isNavigation) {
  const exact = await caches.match(request, { ignoreSearch: true });
  if (exact) return exact;
  if (isNavigation) {
    const idx = await caches.match('./index.html', { ignoreSearch: true });
    if (idx) return idx;
    const root = await caches.match('./', { ignoreSearch: true });
    if (root) return root;
    return buildOfflineFallbackResponse();
  }
  return new Response('', { status: 503, statusText: 'Offline' });
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const asset of ASSETS) {
        try {
          const freshRes = await fetch(asset, { cache: 'reload' });
          if (freshRes && freshRes.ok) {
            await cache.put(asset, freshRes);
          }
        } catch (_) {}
      }
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const hasMain = Boolean((await cache.match('./index.html')) || (await cache.match('./')));
      if (hasMain) {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      }
      await self.clients.claim();
    })()
  );
});

function fetchWithTimeout(urlStr, ms = 4500) {
  return new Promise((resolve, reject) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error('sw-timeout'));
    }, ms);
    const bustUrl = urlStr + (urlStr.includes('?') ? '&' : '?') + '_v=' + Date.now();
    fetch(bustUrl, { cache: 'no-store', signal: ctrl.signal })
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

self.addEventListener('fetch', (e) => {
  // Jamás interceptar ni reescribir peticiones cross-origin (Google OAuth, Supabase, APIs externas), analytics.html ni llamadas POST/API
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin) || e.request.url.includes('/api/') || e.request.url.includes('.apk') || e.request.url.includes('analytics.html')) return;
  const reqPath = new URL(e.request.url).pathname;
  const isMainAppRoute = reqPath.endsWith('/') || reqPath.endsWith('/index.html');
  const isNavigation = e.request.mode === 'navigate' || isMainAppRoute;

  e.respondWith(
    (async () => {
      try {
        const res = await fetchWithTimeout(e.request.url, isNavigation ? 4500 : 6000);
        if (res && res.status === 200) {
          // Clonar ANTES de retornar res al navegador (evita "Response body is already used")
          const cloneReq = res.clone();
          const cloneRoot = isNavigation && isMainAppRoute ? res.clone() : null;
          const cloneIdx = isNavigation && isMainAppRoute ? res.clone() : null;
          caches.open(CACHE_NAME).then((c) => {
            c.put(e.request, cloneReq).catch(() => {});
            if (cloneRoot) c.put('./', cloneRoot).catch(() => {});
            if (cloneIdx) c.put('./index.html', cloneIdx).catch(() => {});
          });
          return res;
        }
        return await findCachedAppShell(e.request, isNavigation);
      } catch (_) {
        return await findCachedAppShell(e.request, isNavigation);
      }
    })()
  );
});

let _swSolarAlarmTimer = null;

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'CANCEL_SOLAR_ALARM') {
    if (_swSolarAlarmTimer) {
      clearTimeout(_swSolarAlarmTimer);
      _swSolarAlarmTimer = null;
    }
  } else if (data.type === 'SCHEDULE_SOLAR_ALARM') {
    if (_swSolarAlarmTimer) clearTimeout(_swSolarAlarmTimer);
    const delay = Math.max(1000, Number(data.delayMs) || 0);
    const mins = Number(data.minutesTarget) || 10;
    event.waitUntil(
      new Promise((resolve) => {
        _swSolarAlarmTimer = setTimeout(() => {
          _swSolarAlarmTimer = null;
          self.registration.showNotification('☀️ ¡Dosis de Vitamina D completada!', {
            body: `Cumpliste tus ${mins} min de sol seguro. Pasá a la sombra o aplicate protector solar.`,
            icon: './icon-192.png',
            badge: './icon-192.png',
            vibrate: [450, 160, 450, 160, 650],
            tag: 'michufit-vitd-timer',
            renotify: true,
            requireInteraction: true
          }).catch(() => {}).finally(resolve);
        }, delay);
      })
    );
  }
});
