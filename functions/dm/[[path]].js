// 4dm inside 4leaf: everything under /dm/ is served from 4dm's own deployment (4dm.pages.dev), so 4leaf and 4dm are
// one website with one sign-in. A Cloudflare Pages Function: it runs only for /dm and /dm/*; the rest of 4leaf is
// served as before.
const UPSTREAM = "https://4dm.pages.dev";
const PASS = ["accept", "accept-encoding", "accept-language", "if-none-match", "if-modified-since", "range", "user-agent"];

export async function onRequest({ request }) {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  if (url.pathname === "/dm") return Response.redirect(`${url.origin}/dm/${url.search}`, 308); // its files are relative to /dm/
  const headers = new Headers();
  for (const h of PASS) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
  const res = await fetch(UPSTREAM + url.pathname.slice(3) + url.search, { method: request.method, headers, redirect: "manual" });
  const out = new Response(res.body, res);
  // 4dm's own redirects ("/index.html" -> "/") point at its root: keep them inside /dm/.
  const loc = res.headers.get("location");
  if (loc) out.headers.set("location", loc.startsWith("/") ? "/dm" + loc : loc.replace(UPSTREAM + "/", "/dm/"));
  return out;
}
