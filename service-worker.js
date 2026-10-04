const CACHE_NAME = "haiku-leaner-shell-v6";
// Cloudflare Pages redirects index.html to ./; cache the canonical launch URL.
const SHELL_FILES = ["./", "./manifest.webmanifest", "./src/app.js", "./src/assets.js",
  "./src/db.js", "./src/generator.js", "./src/preference-model.js", "./src/inference.js", "./src/user-dataset.js", "./src/phrase-input.js", "./src/styles.css",
  "./public/icons/icon-192.png", "./public/icons/icon-512.png", "./public/icons/apple-touch-icon.png", "./public/icons/haiku.svg"];
function assetUrl(path) { return new URL(path, self.registration.scope); }
async function navigationResponse(response) {
  if (!response.redirected) return response;
  // WebKit rejects followed redirects returned to a navigation request.
  return new Response(await response.arrayBuffer(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
async function ready() {
  if (!(await caches.keys()).includes(CACHE_NAME)) return false;
  const cache = await caches.open(CACHE_NAME);
  return (await Promise.all(SHELL_FILES.map((path) => cache.match(assetUrl(path))))).every(Boolean);
}
self.addEventListener("install", (event) => event.waitUntil((async () => {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(SHELL_FILES.map((path) => new Request(assetUrl(path), { cache: "reload" })));
  } catch (error) {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    clients.forEach((client) => client.postMessage({ type: "OFFLINE_CACHE_FAILED" }));
    await caches.delete(CACHE_NAME);
    throw error;
  }
})()));
self.addEventListener("message", (event) => {
  if (event.data?.type !== "CHECK_OFFLINE_CACHE" || !event.ports?.[0]) return;
  event.waitUntil(ready().then((value) => event.ports[0].postMessage({ type: "OFFLINE_CACHE_STATUS", ready: value })));
});
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  const names = await caches.keys();
  await Promise.all(names.filter((name) => name.startsWith("haiku-leaner-") && name !== CACHE_NAME).map((name) => caches.delete(name)));
  await self.clients.claim();
})()));
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (new URL(request.url).origin !== self.location.origin || request.method !== "GET") return;
  if (request.mode === "navigate") {
    event.respondWith(caches.open(CACHE_NAME).then(async (cache) => {
      const response = await cache.match(assetUrl("./")) ?? await fetch(request).catch(() => Response.error());
      return navigationResponse(response);
    }));
    return;
  }
  event.respondWith(caches.open(CACHE_NAME).then(async (cache) => (await cache.match(request)) ?? fetch(request)));
});
