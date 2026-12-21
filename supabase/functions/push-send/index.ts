// Sends a phone notification (Web Push) for a new activity row or DM.
// Called only by the push_on_insert database trigger, which proves itself with a shared secret.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const SITE = "https://4leaf.pages.dev/";
const VAPID_PUBLIC = "BCkbRLVqdsoL3xgTIjWuXPfZA7hhWqFP9IrTFwqfK61ujG2srqacd3vzFyuz59jbmcGlIMcC7O7TP2mQls_dyVg";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

let config: { hook_secret: string; vapid_private: string } | null = null;
async function loadConfig() {
  if (!config) {
    const { data, error } = await db.rpc("push_config").single();
    if (error || !data) throw new Error("push config missing");
    config = data as typeof config;
    webpush.setVapidDetails(SITE, VAPID_PUBLIC, config!.vapid_private);
  }
  return config!;
}

const clip = (s: string, n = 120) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const VERB: Record<string, (b: string) => string> = {
  like: () => "liked your video",
  follow: () => "started following you",
  comment: (b) => (b ? `commented: ${b}` : "commented on your video"),
  reply: (b) => (b ? `replied: ${b}` : "replied to your comment"),
  heart: () => "hearted your comment",
  post: (b) => (b ? `posted a new video: ${b}` : "posted a new video"),
  mention: (b) => (b ? `mentioned you: ${b}` : "mentioned you"),
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let cfg;
  try { cfg = await loadConfig(); } catch { return new Response("Not configured", { status: 500 }); }
  const given = req.headers.get("x-push-secret") ?? "";
  if (!cfg.hook_secret || given !== cfg.hook_secret) return new Response("Forbidden", { status: 403 });

  const { table, record: r } = await req.json().catch(() => ({}));
  if (!r) return new Response("Bad request", { status: 400 });

  let to: string, actor: string, body: string, url: string, tag: string;
  if (table === "messages") {
    to = r.recipient_id; actor = r.sender_id;
    body = r.gif_url ? "Sent a GIF" : r.video_id && !r.body ? "Shared a video" : clip(r.body ?? "");
    url = `#/dm/${actor}`; tag = `dm-${actor}`;
  } else if (table === "notifications") {
    to = r.user_id; actor = r.actor_id;
    body = (VERB[r.type] ?? VERB.comment)(clip(r.body ?? ""));
    url = r.video_id ? `#/watch/${r.video_id}` : `#/u/${actor}`; tag = `n-${r.id}`;
  } else if (table === "test") {
    // Sent by hand from SQL to check a device: { table: "test", record: { user_id } }
    to = r.user_id; actor = ""; body = "Notifications are working 🍀"; url = ""; tag = "test";
  } else return new Response("Ignored", { status: 200 });
  if (!to || to === actor) return new Response("Ignored", { status: 200 });

  const [{ data: who }, { data: subs }] = await Promise.all([
    actor ? db.from("profiles").select("username,display_name").eq("id", actor).maybeSingle() : Promise.resolve({ data: null }),
    db.from("push_subscriptions").select("endpoint,p256dh,auth").eq("user_id", to),
  ]);
  const title = table === "test" ? "4leaf" : who?.display_name || `@${who?.username ?? "someone"}`;
  const payload = JSON.stringify({ title, body, url, tag });

  let sent = 0;
  const failed: { code?: number; why?: string }[] = [];
  await Promise.all((subs ?? []).map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 60 * 60 * 24 });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      failed.push({ code, why: String((e as { body?: string }).body ?? (e as Error).message).slice(0, 200) });
      // The device turned notifications off or the app was removed: forget it.
      if (code === 404 || code === 410) await db.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
    }
  }));
  return new Response(JSON.stringify({ sent, failed }), { headers: { "Content-Type": "application/json" } });
});
