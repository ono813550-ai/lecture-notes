// オフラインでも開けるようにするための仕組み（Service Worker）。
// ネットにつながっているときは最新のファイルを取りに行き、つながらないときは保存しておいたファイルを使う。
// ※ 録音した音声はここではなく IndexedDB に保存している。
const CACHE = "lecture-recorder-v15";
const FILES = ["./", "index.html", "feedback-widget.js", "notebook-config.js", "notebook.js", "app.js", "manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== "shared-files").map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// 録音アプリの「共有」→「授業ノート」で送られてきたファイルを受け取り、いったん保管してからアプリを開く
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "POST" || !url.pathname.endsWith("/share-target")) return;
  e.respondWith((async () => {
    const form = await e.request.formData();
    const box = await caches.open("shared-files");
    let n = 0;
    for (const f of form.getAll("audio")) {
      if (!(f instanceof File)) continue;
      await box.put(`./shared/${Date.now()}-${n++}`, new Response(f, { headers: {
        "Content-Type": f.type || "application/octet-stream",
        "X-File-Name": encodeURIComponent(f.name), "X-Last-Modified": String(f.lastModified || Date.now()) } }));
    }
    return Response.redirect("./?shared=" + n, 303);
  })());
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request.url, { cache: "no-cache" }).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request).then(r => r || caches.match("index.html")))
  );
});
