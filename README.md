# 4leaf

4leaf is a short-video social app with a vertical feed, creator profiles, follows, likes, saves, comments and replies, direct messages, notifications, sounds, and moderation tools.

## Project layout

- `index.html` — app shell and page structure.
- `styles.css` — application styles.
- `app.js` — browser-side application logic.
- `privacy.html` — public privacy policy.
- `sw.js` and `manifest.webmanifest` — PWA service worker and install metadata.
- `icons/` — app icons.
- `supabase/` — SQL schema and incremental SQL changes, plus Edge Functions.
- `gif-proxy/` — Node.js service for GIF search and public link previews.

## Browser app

The app is a static site. Deploy the repository root to a static host such as Cloudflare Pages, keeping the published root at the repository root so `index.html`, `privacy.html`, `sw.js`, and `manifest.webmanifest` remain at their expected paths.

The app uses Supabase for authentication, database access, realtime events, and Edge Functions. Video and image uploads are signed by the `media-upload` Edge Function and sent directly to Cloudinary; media bytes do not pass through Supabase Storage.

## GIF and link-preview service

Requirements: Node.js 18 or newer.

From `gif-proxy/`:

```sh
npm install
npm test
npm start
```

Environment variables:

- `KLIPY_KEY` — server-side Klipy API key. Do not put this in browser code.
- `ALLOWED_ORIGINS` — comma-separated browser origins allowed by CORS. Set this to the exact production origins; the default is `https://notanaidev.github.io`.
- `PORT` — optional listening port; defaults to `10000`.

The link-preview endpoint accepts only public HTTP(S) destinations, rejects private/reserved IP ranges, pins the validated DNS result to the outbound connection, rechecks every redirect, and caps response bodies.

## Supabase and Cloudinary

- Apply `supabase/schema.sql` to a new database first, then apply the feature SQL files in the order required by their dependencies. These SQL files are incremental changes, not independent schemas.
- Deploy `supabase/functions/media-upload/index.ts` as the `media-upload` Edge Function.
- Configure the Edge Function secrets `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET`; Supabase provides the project URL and anon key to Edge Functions.
- Keep the Cloudinary API secret and any service-role key server-side. Never commit secrets to this repository.
- The upload signer currently allows video files up to 100 MB and image files up to 10 MB. The browser can attempt to optimize videos up to two minutes long; the final video sent to Cloudinary must still be 100 MB or smaller.

## Checks

- Run `npm test` in `gif-proxy/` after changing the proxy.
- Run `node --check app.js` and `node --check gif-proxy/server.js` to catch JavaScript syntax errors.
- SQL migrations should be tested against a disposable Supabase project before production.
- Test uploads with a short video, a video above the optimization threshold, a video longer than two minutes, and an interrupted upload before publishing.
