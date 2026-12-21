// Which 4leaf build is live (Cloudflare Pages sets CF_PAGES_COMMIT_SHA): a Home Screen app left open compares it
// with the build it started on, and reloads into the new one when it comes back to the screen.
export const onRequestGet = ({ env }) =>
  new Response(env.CF_PAGES_COMMIT_SHA || "", { headers: { "content-type": "text/plain", "cache-control": "no-store" } });
