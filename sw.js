// Работа без сети и на плохой сети (02.11). Данные (/api/) и другие сайты не трогаем.
// Страница и файлы без версии: сначала сеть — свежая версия; сеть молчит дольше WAIT, а в кэше есть — отдаём из кэша,
// ответ сети всё равно докачивается в кэш (свежая версия — при следующем открытии). Сети нет совсем — кэш, для страницы — запасная.
// Файлы с версией в адресе (?v=<хеш содержимого>, ставит сборка — version_assets) не меняются: сразу из кэша, старые версии того же файла чистим.
const CACHE = 'app-v1', WAIT = 3000;
const SHELL = null;
const adminPath = p => { if (!false) return false; try { p = decodeURIComponent(p); } catch (_) {} return p === '/admin.html' || p.startsWith('/admin.html/') || p === '/_' || p.startsWith('/_/'); };
let slowUntil = 0;   // страница пришла из кэша по таймауту — 30 с остальное тоже сразу из кэша (иначе каждый файл ждал бы ещё WAIT)
self.addEventListener('install', e => e.waitUntil((async () => {
  if (SHELL) {
    const cache = await caches.open(SHELL.name);
    const installShell = mode => cache.addAll(SHELL.files.map(([url, integrity]) => new Request(url, { integrity, cache: mode })));
    try {
      // При первом посещении браузер уже загрузил страницу и скрипты до установки worker.
      await installShell('force-cache');
    } catch {
      // Кэш устарел или сеть разово отказала. Получаем свежий комплект с теми же проверками хешей.
      await installShell('reload');
    }
  }
  await self.skipWaiting();
})()));
self.addEventListener('activate', e => e.waitUntil((async () => {
  // Публичная PWA не должна открывать устаревшую админку из кэша, даже без сети.
  if (false) for (const name of await caches.keys()) {
    if (SHELL && name.startsWith('retenote-shell-') && name !== SHELL.name) { await caches.delete(name); continue; }
    const c = await caches.open(name);
    for (const r of await c.keys()) if (adminPath(new URL(r.url).pathname)) await c.delete(r);
  }
  await self.clients.claim();
})()));
const keep = (r, res) => caches.open(CACHE).then(async c => {
  await c.put(r, res);
  const u = new URL(r.url);
  if (!u.searchParams.has('v')) return;
  for (const k of await c.keys()) { const ku = new URL(k.url); if (ku.pathname === u.pathname && ku.search !== u.search) await c.delete(k); }
});
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== self.location.origin || u.pathname.includes('/api/') || adminPath(u.pathname)) return;
  const nav = r.mode === 'navigate', fixed = u.searchParams.has('v');
  // На лендинге v выбирает вариант страницы, а не версию файла.
  if (SHELL && nav && (u.pathname === '/' || u.pathname === '/index.html')) {
    // Справка открывает лендинг явно. При восстановлении вкладки без сети
    // оставляем этот адрес и показываем ранее загруженную страницу.
    if (u.pathname === '/' && u.search === '?home') {
      e.respondWith(fetch(r).then(async res => {
        if (res.ok && res.type === 'basic' && !res.redirected)
          await keep(r, res.clone()).catch(() => {});
        return res;
      }, async () => (await caches.match(r, { cacheName: CACHE })) || Response.error()));
      return;
    }
    e.respondWith(fetch(r).catch(() => Response.redirect(new URL('/app/', u), 302)));
    return;
  }
  const appNav = SHELL && nav && (u.pathname === '/app/' || u.pathname === '/app/index.html');
  const cached = () => appNav ? caches.match('/app/', { cacheName: SHELL.name }) : caches.match(r, { ignoreSearch: nav });
  const fromNet = () => {
    const net = fetch(r);
    e.waitUntil(net.then(res => { if (!appNav && res.ok && res.type === 'basic') return keep(r, res.clone()); }).catch(() => {}));
    return net;
  };
  if (fixed && !nav) { e.respondWith(caches.match(r).then(m => m || fromNet())); return; }
  const net = fromNet();
  const wait = !nav && Date.now() < slowUntil ? 0 : WAIT;
  e.respondWith(new Promise(resolve => {
    let done = false;
    const give = x => { if (x && !done) { done = true; clearTimeout(t); resolve(x); } };
    const t = setTimeout(() => cached().then(m => { if (m && nav) slowUntil = Date.now() + 30000; give(m); }), wait);
    net.then(async res => {
      if (nav && !done) slowUntil = 0;
      give(appNav && res.status >= 500 ? (await cached()) || res : res);
    }, () => cached()
      .then(m => m || (nav ? caches.match(new URL('./', self.registration.scope).href) : null))
      .then(m => { if (m) give(m); else if (!done) { done = true; clearTimeout(t); resolve(Response.error()); } }));
  }));
});
