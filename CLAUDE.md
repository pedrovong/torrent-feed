# Torrent Feed: project notes for Claude

Self-hosted PWA + backend for triaging torrent feeds with swipe gestures and sending items to Transmission. Design source of truth: `design_handoff_torrent_feed/` (README.md is the spec; `Torrent Feed.dc.html` is the prototype). User-facing docs: `README.md`. Bugs and ideas: `BACKLOG.md` (update it as items are logged or fixed).

## Layout
- `server/` Fastify 5 + TypeScript (ESM, NodeNext, `.js` import suffixes) + better-sqlite3 (FTS5). Entry `src/index.ts`, routes in `src/routes.ts`, ingest/scheduler `src/ingest.ts`, detail-page + image pipeline `src/details.ts` / `src/detailParser.ts`, SSRF-safe fetch `src/safeFetch.ts`, Transmission RPC `src/transmission.ts`, passkeys and session cookies `src/auth.ts`, names/posters/ratings per show or film `src/catalogue.ts` (background lookups on TVmaze/Wikipedia, `titles` table), source parsers `src/sources/` (Knaben JSON, RSS/Torznab). Tests (vitest): `src/server.test.ts` (parsers), `src/auth.test.ts` (starts the real server with a software passkey), `src/actions.test.ts` (send, undo, pruning and detail pages against local stand-ins).
- `server/src/picks/` smart picks: `store.ts` (choice log and tables, none with foreign keys to items), `taste.ts` (pure scoring), `jellyfin.ts` (read-only), `embed.ts` (Ollama), `engine.ts` (one pass a minute: sync, score, pick), `routes.ts`. Tests: `src/picks.test.ts`.
- `web/` React 19 + Vite 6 + TanStack Query + vite-plugin-pwa. Hash routing (`src/nav.ts`), swipe gestures via pointer events (`components/SwipeRow.tsx`, `screens/Detail.tsx`), optimistic send/hide + Undo (`src/actions.ts`), design tokens in `src/theme.css`. `toCards` in `src/lib.ts` turns releases into one card per episode or film; phones get `SwipeRow`, screens from 900px get `GridCard` and a side-panel Detail. Config (server URL, token, theme) in localStorage (`src/store.ts`).
- `Dockerfile` (3-stage, node:22, runs as `node`), `docker-compose.yml`, `deploy/truenas-app.yaml` (TrueNAS "Install via YAML": pulls `ghcr.io/pedrovong/torrent-feed:latest` and runs watchtower for auto-updates; image is built by `.github/workflows/docker.yml` on push to main), `deploy/*.tar.gz` (saved image, gitignored).

## Commands
- Server dev: `cd server && API_TOKEN=devtoken npm run dev` (port 8080). Tests: `npm test`. Typecheck: `npx tsc --noEmit`.
- Web dev: `cd web && npm run dev` (proxies /api to :8080). Build: `npm run build`.
- Image: `docker build -t torrent-feed:latest .` then `docker save torrent-feed:latest | gzip > deploy/torrent-feed-image.tar.gz`.
- API is under `/api`, bearer token from `API_TOKEN` (or generated into `/data/api-token`).

## Status (as of 2026-10-03, end of day)
- Built to full handoff scope: ingest, items API, Transmission send/undo, image caching, Feed, Detail, menu/theme, Settings, Sources + feed editor, Search, PWA, Docker.
- Verified: 20 unit tests; real Knaben ingest (100 items); Docker image builds, runs as uid 568, healthy, data persists across restart; send/duplicate/undo against a real Transmission 4.1.3 container; user tested locally in browser ("works well").
- Deploy pipeline: tests, then boots the image, then publishes `:latest`; `/api/status` `build` and Settings → Running build show the live commit.
- Deployed to TrueNAS SCALE 25.10.7 as a custom app from `deploy/truenas-app.yaml`; auto-deploys on push to main (GitHub Actions → public GHCR image → watchtower). Confirmed working. Repo is public.
- Added since: Refresh feeds menu item (replaced pull-to-refresh, which froze on Edge/iOS), sort picker + asc/desc on Today (category chips removed), iOS width fix. Checked on iPhone 15 Pro in Edge.
- Not verified: PWA install over HTTPS, docker-compose.yml, reverse proxy.

## Known issues and gotchas
- **Look** (2026-12-27 refresh, replaces the handoff's visuals): colour comes from artwork (`titles.color` becomes `--tint`), main buttons are neutral, green means sent/healthy. Names use the bundled Archivo font (`web/src/fonts`), everything else the system font. Nothing may load from other sites; artwork goes through `/api/art`.
- **Glass** (`.glass` in `theme.css`, after iOS/macOS 27): only for controls and navigation that float over content, never for cards. The phone has a floating tab bar (Feed, Picks, Sources, Settings) plus search button (`Nav` in `Menu.tsx`; desktop width scales with the number of tabs; Pedge asked for the iOS look, so this replaces the handoff's "no tab bar"). Blur stays at 8px: larger radii leave sharp ghosts in Chromium's software renderer. Bending light at the edges isn't possible in Safari.
- **NSFW and artwork**: list cards never load an NSFW item's poster, the shelf skips them, and the background worker doesn't look up titles that only NSFW sources list. Feed cards only ever use catalogue posters, never uploaders' images. Keep it that way.
- **Categories**: `items.feed_category` is the feed's own label, `items.category` is where `fileUnder` (`normalize.ts`) files it given the source's default. The default only fills in for "Other", except NSFW, which covers the whole source. Test for NSFW with `IS_NSFW` from `db.ts` (category or marked source), never `sources.nsfw` alone. Today's "All" (`category=All`) leaves NSFW out; it only shows under the NSFW filter (Pedge's choice).
- Raise `PARSER_VERSION` in `catalogue.ts` when `parseRelease` changes, so stored items are re-read. `CATALOGUE=0` turns lookups off (tests).
- The server lists `web/dist` files at startup; restart it after rebuilding the web app.
- **Passkeys** are bound to the origin they were registered on (stored per passkey, taken from the browser's `Origin` header, so no public-URL setting). Changing hostname means re-adding them with the API token. Challenges are HMAC-signed, not stored. Never report bearer-token validity from the public `/auth/*` routes: it would bypass the guess limit. `@simplewebauthn/*` stays on `^13` (v14 needs Node 22).
- **Detail pages**: Nyaa and Tokyo Toshokan pages load and are parsed (Nyaa's description is raw Markdown, needs `marked`). `knaben.xyz/*/description.php` (Pirate Bay items) returns 403 to bots on purpose; don't try to bypass it; `src/pirateBay.ts` uses `apibay.org` instead (works from the user's NAS, 403 from cloud IPs, says "does not exsist" for some valid torrents, especially new ones). `src/titleInfo.ts` fills gaps from TVmaze/Wikipedia by exact title, `src/torrentFile.ts` reads file lists from `.torrent` links. Wikipedia rate-limits shared cloud IPs (429).
- Dependency pins exist for Node 20.17 compatibility: `better-sqlite3@^12` (v13 segfaults), no `sanitize-html` (newer ones need `require(esm)`; sanitizing is done with cheerio in `detailParser.ts`), `vitest@^3`. If npm complains about rolldown/native bindings, delete node_modules and package-lock.json and reinstall.
- Docker named volumes inherit the image's `/data` ownership (uid 1000); with `user: 568:568` use a host path owned by 568 (TrueNAS datasets are fine).
- On Windows Git Bash, prefix docker commands with `MSYS_NO_PATHCONV=1` when passing container paths.
- Browser automation drag tool doesn't send pointerup; test swipes by dispatching `PointerEvent`s manually.
- **Sending and undo** go through `src/send.ts` (`sendItem`, `restoreItem`). `client_owned` says whether we added the torrent; never remove one we didn't.
- **Smart picks**: record choices with `recordChoice` wherever an item's state changes; the shared send/undo path in `src/send.ts` already does. The app's own downloads are logged with `auto = 1` and must never count as the user's taste. Auto-download fails closed (no free-space answer means no download) and the server enforces the track record, not just the UI. EmbeddingGemma needs its task prefix (`embed.ts`). Jellyfin wants `Authorization: MediaBrowser Token="..."`; `X-Emby-Token` is gone in version 12.
- **Untrusted URLs** go through `safeFetch`, which checks addresses inside the connection's DNS lookup. Saved cookies go in `siteHeaders`, never `headers`. Untrusted HTML goes through `load()` in `detailParser.ts`, which refuses very deep nesting (cheerio's `domutils` stalls on it and has no compatible fix yet, so `npm audit` still lists it).
- A strict Content-Security-Policy is set in `src/index.ts`: everything must come from our own origin.
- A weak `API_TOKEN` only warns, because refusing to start would lock the owner out through auto-deploy.
- Haptics use `navigator.vibrate` (not on iOS Safari). API token lives in localStorage.
