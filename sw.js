// 4leaf service worker: shows phone notifications and opens the right screen when one is tapped.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "4leaf", {
    body: d.body || "",
    icon: "icons/icon-192.png?v=4",
    badge: "icons/favicon-32.png?v=4",
    tag: d.tag,
    renotify: !!d.tag,
    data: { url: d.url || "" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const hash = (e.notification.data && e.notification.data.url) || "";
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // 4dm (under /dm/) has its own worker and notifications: only 4leaf's own windows here.
    const win = wins.find((w) => w.url.startsWith(self.registration.scope) && !new URL(w.url).pathname.startsWith("/dm/"));
    if (win) { await win.focus(); win.postMessage({ open: hash }); return; }
    await self.clients.openWindow(self.registration.scope + hash);
  })());
});
