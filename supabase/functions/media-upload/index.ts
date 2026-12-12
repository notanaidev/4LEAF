// Signs direct browser uploads to Cloudinary so video files never pass through Supabase.
// Secrets: CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET
import { createClient } from "npm:@supabase/supabase-js@2";
import { createHash } from "node:crypto";

const env = Deno.env.toObject();
// Trim pasted keys so a stray space or newline doesn't break the signature.
const KEY = (env.CLOUDINARY_API_KEY || "").trim(), SECRET = (env.CLOUDINARY_API_SECRET || "").trim();
const API = "https://api.cloudinary.com/v1_1/vfengiep/video"; // cloud name is public (it is in every video URL)
const MAX_VIDEO = 100 * 1024 ** 2; // Cloudinary free plan limit
const MAX_IMAGE = 10 * 1024 ** 2; // Cloudinary free plan image limit
const IMAGE_API = "https://api.cloudinary.com/v1_1/vfengiep/image";
const STREAM = "c_limit,w_1280,h_1280,q_auto,vc_h264"; // must match index.html's videoURL
const LITE = "c_limit,w_720,h_720,q_auto:eco,vc_h264"; // lighter copy for slow devices/connections; must match index.html
const PATH = /^([0-9a-f-]{36}\/[0-9a-f-]{36})\.[a-z0-9]+$/; // "<user id>/<uuid>.<ext>"

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "content-type": "application/json" } });

// Cloudinary signature: SHA-1 of the sorted params plus the API secret.
export function sign(params: Record<string, string>, secret: string) {
  const s = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&");
  return createHash("sha1").update(s + secret).digest("hex");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const body = await req.json().catch(() => ({}));

  const supa = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY);
  const token = (req.headers.get("authorization") || "").replace(/^Bearer /i, "");
  const { data: { user } } = await supa.auth.getUser(token);
  if (!user) return json({ error: "Sign in to upload." }, 401);

  const timestamp = String(Math.floor(Date.now() / 1000));

  if (body.action === "sign") {
    const size = Number(body.size);
    if (!String(body.type || "").startsWith("video/") || !(size > 0 && size <= MAX_VIDEO)) {
      return json({ error: "Videos must be under 100 MB." }, 400);
    }
    const public_id = `${user.id}/${crypto.randomUUID()}`;
    // Have Cloudinary build the streaming copy (H.264, max 1280px, auto quality) right after upload,
    // so the first viewer doesn't wait for it. Must match the transformation in index.html's videoURL.
    const params = { eager: `${STREAM}/mp4|${LITE}/mp4`, eager_async: "true", public_id, timestamp };
    return json({
      url: `${API}/upload`,
      fields: { ...params, api_key: KEY, signature: sign(params, SECRET) },
    });
  }

  if (body.action === "sign_image") {
    // GIFs and pictures in comments. Cloudinary also checks the real format against allowed_formats.
    const size = Number(body.size);
    if (!/^image\/(gif|png|jpeg|webp)$/.test(String(body.type || "")) || !(size > 0 && size <= MAX_IMAGE)) {
      return json({ error: "GIFs and pictures must be GIF, PNG, JPG or WebP and under 10 MB." }, 400);
    }
    const params = { allowed_formats: "gif,png,jpg,webp", public_id: `${user.id}/c/${crypto.randomUUID()}`, timestamp };
    return json({ url: `${IMAGE_API}/upload`, fields: { ...params, api_key: KEY, signature: sign(params, SECRET) } });
  }

  if (body.action === "sound") {
    // A video that reuses another video's sound: build its copy (own audio removed, the source's audio
    // laid over it) now, so the first viewer gets the full video.
    const m = String(body.path || "").match(PATH), src = String(body.sound || "").match(PATH);
    if (!m || !m[1].startsWith(user.id + "/")) return json({ error: "Not your file." }, 403);
    if (!src) return json({ error: "Unknown sound." }, 400);
    const params = {
      eager: [STREAM, LITE].map((t) => `${t}/ac_none/l_audio:${src[1].replace("/", ":")}/fl_layer_apply/mp4`).join("|"),
      eager_async: "true", public_id: m[1], timestamp, type: "upload",
    };
    const form = new URLSearchParams({ ...params, api_key: KEY, signature: sign(params, SECRET) });
    const r = await fetch(`${API}/explicit`, { method: "POST", body: form });
    return json({ ok: r.ok }, r.ok ? 200 : 502);
  }

  if (body.action === "delete") {
    // Stored paths look like "<user id>/<uuid>.<ext>"; the public_id is the part before the extension.
    const path = String(body.path || "");
    const m = path.match(PATH);
    if (!m || !path.startsWith(user.id + "/")) return json({ error: "Not your file." }, 403);
    const params = { public_id: m[1], timestamp };
    const form = new URLSearchParams({ ...params, api_key: KEY, signature: sign(params, SECRET) });
    const r = await fetch(`${API}/destroy`, { method: "POST", body: form });
    return json({ ok: r.ok }, r.ok ? 200 : 502);
  }

  if (body.action === "usage") {
    // Cloudinary plan usage (credits, storage, bandwidth), for admins only.
    const authed = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { global: { headers: { Authorization: `Bearer ${token}` } } });
    const { data: admin } = await authed.rpc("is_admin");
    if (!admin) return json({ error: "Admins only." }, 403);
    const r = await fetch("https://api.cloudinary.com/v1_1/vfengiep/usage", {
      headers: { Authorization: "Basic " + btoa(`${KEY}:${SECRET}`) },
    });
    const u = await r.json().catch(() => ({}));
    if (!r.ok) return json({ error: "Couldn't read usage." }, 502);
    return json({
      plan: u.plan, last_updated: u.last_updated,
      credits: u.credits, storage: u.storage, bandwidth: u.bandwidth, transformations: u.transformations,
      resources: u.resources, derived_resources: u.derived_resources,
    });
  }

  return json({ error: "Unknown action." }, 400);
});
