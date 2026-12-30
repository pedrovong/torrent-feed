# Torrent Feed

A self-hosted web app (installable PWA) for triaging a feed of torrents with swipe gestures, plus the backend that ingests feeds and sends items to Transmission. Design reference: `design_handoff_torrent_feed/`.

- **Swipe right** a row to send it to Transmission, **swipe left** to hide it, **tap** for details. Every action has an Undo toast.
- **Pull down** at the top of the feed to check every source now (also in the `⋯` menu), and press **Feed** again to go back to the top.
- **One card per episode or film**, with its poster, name and rating. Swiping sends the best-seeded release (hiding covers all of them); tap the card to pick another version and follow the download. On a computer the feed is a poster grid. **Show** and **Sort** at the top pick a category and an order; both are remembered on each device. NSFW items (that category, or any source marked NSFW) only show when you pick **NSFW**; Search still finds them. Their cards show no image until you turn on **NSFW images**, the eye button in the bar; that is remembered on each device too.
- Names and artwork come from TVmaze (TV), Stremio's Cinemeta (films) and Wikipedia (films Cinemeta lacks). The server looks up each show or film once and keeps the images; your devices never contact those sites. TVmaze, Cinemeta and Wikipedia aren't asked in the background about titles that only NSFW sources list. An adult video whose uploader gave no images shows photos of any performers in its title that [Wikidata](https://www.wikidata.org) has a photo of. The server fetches that list once a week and matches it locally, so the title isn't sent anywhere. For scene covers and many more performers, paste a [StashDB](https://stashdb.org) key under Settings → NSFW images (free account, invite code in [their guide](https://guidelines.stashdb.org/docs/faq_getting-started/stashdb/accessing-stash-boxes/)). StashDB is then asked first, and gets the title of every NSFW video in the last 7 days of your feed that has no images of its own. With *Fetch details ahead* turned off, it only gets those you open or, with NSFW images turned on, that stay on screen in a list. Drawn adult work, and adult items that suggest someone under 18, never get images: the server doesn't look them up, download, keep or show them. It goes by title, label, site and description, and blocks when in doubt, so some ordinary items (such as titles with "teen") go without too.
- **Backend** (Fastify + SQLite) polls your sources, dedupes by info hash, parses quality tags, serves the API and the built web app from one container.
- **Sources**: Knaben JSON API and RSS / Atom / Torznab (Jackett, Prowlarr).

```
server/   Fastify + TypeScript + SQLite (better-sqlite3, FTS5 search)
web/      React + Vite + TanStack Query PWA
Dockerfile, docker-compose.yml   single image, one port, one /data volume
```

## Run locally (development)

Node 20+ required.

```bash
# terminal 1: API on :8080
cd server && npm install && API_TOKEN=devtoken npm run dev

# terminal 2: web on :5173 (proxies /api to :8080)
cd web && npm install && npm run dev
```

Open http://localhost:5173 and sign in with the API token. Then **Sources → Add** and paste a feed URL, e.g. your Knaben query:

```
https://api.knaben.org/v2/browse?c=2000000%2C1001000&t=thepiratebay%2C1337x&o=date&d=desc&s=100&f=0&xxx&unsafe&dead&seen=604800
```

Tests: `cd server && npm test`.

## Deploy on TrueNAS SCALE

The image has to exist before TrueNAS can run it (custom apps can't build from a Dockerfile). Pick one:

**A. Build on the NAS shell** (simplest, no registry)

```bash
git clone <your repo> /mnt/tank/apps/torrent-feed-src   # or copy this folder over
cd /mnt/tank/apps/torrent-feed-src
docker build -t torrent-feed:latest .
```

**B. Build elsewhere and push** to GHCR / Docker Hub, then reference that image name in the app.

Then create the app (Apps → Discover Apps → **Custom App** → *Install via YAML* on 24.10+; or the Custom App form on older releases):

```yaml
services:
  torrent-feed:
    image: torrent-feed:latest        # or ghcr.io/<you>/torrent-feed:latest
    restart: unless-stopped
    user: "568:568"                   # TrueNAS "apps" user
    ports:
      - "8080:8080"
    environment:
      API_TOKEN: "<long random string>"
      TZ: "America/New_York"
    volumes:
      - /mnt/tank/apps/torrent-feed:/data
```

Create the dataset first and give it to the apps user:

```bash
chown -R 568:568 /mnt/tank/apps/torrent-feed
```

### Auto-deploy (GitHub Actions + GHCR + watchtower)

Every push to `main` runs the server tests, builds an amd64 image (`.github/workflows/docker.yml`), checks that it starts as user 568, and only then publishes `ghcr.io/pedrovong/torrent-feed:latest`. `deploy/truenas-app.yaml` runs that image plus a watchtower container that polls GHCR every 5 minutes and recreates the app when the image changes. New commits reach the NAS within about 5 minutes of the build finishing; data in `/data` is untouched by updates. Settings → *Running build* shows the commit the server is running, so you can compare it with the latest commit on `main`. To go back to an earlier version, set the image tag to that commit's full SHA.

The GHCR package must be **public** (GitHub → Packages → torrent-feed → Package settings → Change visibility), so no registry login or token is needed. For a private package, run `docker login ghcr.io` as root on the NAS and add `REPO_USER` / `REPO_PASS` (a classic PAT with `read:packages`) to the watchtower service.

**Transmission**: in the app's Settings, set RPC URL to wherever Transmission listens, e.g. `http://<truenas-ip>:9091` (the backend adds `/transmission/rpc`). The backend, not your phone, talks to Transmission, so it only needs to be reachable from the container. If Transmission runs as another TrueNAS app, use the NAS IP and its published port rather than `localhost`. The *Default folder* is a path **as Transmission sees it**.

### HTTPS / reverse proxy

iOS only allows "Add to Home Screen" with a service worker (offline shell, auto-update) over HTTPS, and the clipboard buttons need it too. Put a reverse proxy in front (Caddy, Nginx Proxy Manager, Traefik) and forward your hostname to `:8080`. Caddy example:

```
feed.example.com {
    reverse_proxy truenas.local:8080
}
```

Nothing else is needed: the API and web app share one origin, so there is no CORS setup. Wrong token guesses are limited to 10 a minute per address and 100 a minute overall; passkey sign-ins are not affected. The client address is taken from `X-Forwarded-For` only when the request comes from a private or local address, which covers a proxy on the same machine or home network (see `TRUST_PROXY`). Your proxy must add the client's address to that header, as Caddy and Nginx Proxy Manager do by default. **Do not expose port 8080 to the internet without HTTPS**: the token is a bearer token.

### Passkeys

Sign in once with the API token at your `https://` address and choose **Add a passkey** (or use Settings → Sign-in later). After that, any browser with access to that passkey signs in with Face ID, fingerprint or screen lock. Passkeys usually sync through iCloud Keychain, Google Password Manager and the like; for a device outside that sync, use the browser's "use a phone" QR option, then add a passkey there too.

- A passkey only works on the address it was created on. If you change the hostname, sign in with the token and add a new one. Plain `http://` addresses (such as the NAS IP) can use only the token.
- No proxy or environment settings are needed.
- A passkey sign-in lasts 90 days from last use, in an HttpOnly cookie; the token is then removed from that browser. Signing out or removing a passkey in Settings ends it.
- The API token keeps working and is the way back in if you lose your passkeys. Keep it somewhere safe.

### Configuration (env vars)

| Var | Default | Notes |
|---|---|---|
| `API_TOKEN` | generated | If unset, a token is generated once, saved to `/data/api-token` and printed in the log. The example values from this repository are ignored in the same way, and Settings warns about tokens under 20 characters. |
| `TRUST_PROXY` | private networks | Addresses or ranges of reverse proxies to believe, comma separated. Only needed if your proxy has a public address. |
| `DATA_DIR` | `/data` | SQLite DB and cached images. **Back this up.** |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | |
| `OLLAMA_URL` | empty | Starting value for the Ollama address on the Picks tab. |
| `ALLOW_PRIVATE_HOSTS` | off | Set `1` only for testing: disables the SSRF guard on detail pages and images. |

## Smart picks

The **Picks** tab (at the bottom on a phone, at the top on a computer). Every new item gets a score out of 100 for how well it matches what you like, with a short reason. Sort Today by **For you** to see the best first. Nothing about your taste leaves your server.

**What it learns from:** what you send, hide and undo (kept even after items are pruned), your Jellyfin watch history, and what Transmission holds. Finished, rewatched and favourite titles count for a title, abandoned ones against. Things you already have are not suggested again.

**Set it up** (both optional; picks work with neither, less cleverly):

1. *Jellyfin*: in Jellyfin, Dashboard → API Keys → add one. Enter the address (e.g. `http://<nas-ip>:8096`) and key on the Picks tab. The app only reads.
2. *GPU*: in TrueNAS, Apps → Discover Apps → install **Ollama**, and under *Resources Configuration* tick your NVIDIA card. Enter `http://<nas-ip>:30068` (the app's default port) on the Picks tab. The model (`embeddinggemma`, about 620 MB) downloads by itself. Ollama has no password, so don't publish it through your reverse proxy.

The model runs in short batches, is unloaded straight afterwards, and waits while Jellyfin is converting video. This app's own container needs no GPU access.

**Automatic downloads** start as practice: the app notes what it would have downloaded, then checks what you did with it. Sending it (or another release of the same episode or film) counts as right; hiding it, or passing on it for three days while using the app, counts as wrong. After 15 results with at least 80% right in a category, you can switch that category on. If the record drops below that, it goes back to practising. It only takes single episodes, films and music releases, never anything in the NSFW category or from sources marked NSFW, and stops at the limits you set: lowest quality, per day, GB per day, fewest seeders and free disk space. Every automatic download is listed with an Undo.

## Translation

Titles and descriptions in other languages get an English translation in small italics: on cards between the age and the size, on an item's page under each paragraph. It uses the same Ollama address as smart picks, so nothing is sent to an outside service; without one, nothing is translated. The model (`gemma4:e4b`, 6.6 GB) downloads by itself. If your GPU runs short of memory, set *Translation model* on the Picks tab to something smaller, such as `gemma4:e2b`. It covers the feed's last 7 days, titles first, plus any item you open, and waits while Jellyfin is converting video. Turn it off under Settings → Translate to English. Adult text that may be about someone under 18 is never translated.

## How it works

**Ingest.** Each enabled source is polled on its own interval (default 15 min) with exponential backoff on errors (up to 8x). Items dedupe on info hash (fallback: title + size). Seeder/leecher counts refresh on every poll. The status line on the Sources screen shows the last error.

**Descriptions and images.** Knaben's API returns no description, images or file list, only a `details` URL per item. The server fetches that page in the background for everything in the last 7 days of the feed, newest first and one at a time (*Fetch details ahead* in Settings, on by default), or at once when you **open an item**. Items without a picture get another try after a day. The background task stops while less than 2 GB of disk space is free. The server extracts the description, images and file list, caches images as WebP on disk, and serves them through `/api/images/:id`. All third-party fetches block private/loopback addresses (checked at the moment of connecting, also after redirects), cap size and time, and require an image content-type. Descriptions are sanitized and delivered to the app as plain paragraphs.

**Undo.** Hide is just a state flip. Undo after a send also calls Transmission `torrent-remove` (without deleting data) so the item really goes back to *new*. A torrent that was already in Transmission is left alone, and if the removal fails the item stays *sent*. Undoing the dismissal of a sent item makes it *sent* again.

Where the details come from, checked against the live Knaben feed on 2026-12-27:

| Origin | Description and images | File list |
|---|---|---|
| Nyaa | From its page (Markdown, inline images) | From its page |
| Tokyo Toshokan | Submitter's comment and website, when given; the site has no images | From the `.torrent` |
| YTS | Catalogue | From the `.torrent` |
| The Pirate Bay | The uploader's description and linked images, from The Pirate Bay's JSON service (`apibay.org`); catalogue for TV and films until it is listed | From the same service |
| 1337x | Catalogue for TV and films | None |

1337x and YTS pages were not reachable from the test machine, so if either loads for you, its own description is used.

**Wikipedia's limit.** Wikipedia allows about 10 requests a minute from apps that don't give contact details, so films that need it arrive a few per minute; an opened film goes to the front. Most films come from Cinemeta and don't wait for this.

**Catalogue fallback.** When a page can't be read or has no image, the server works out the show or film from the title and asks [TVmaze](https://www.tvmaze.com) (TV, CC BY-SA) or, for films, Cinemeta (the public catalogue behind [Stremio](https://www.strem.io), no account needed) and then English Wikipedia for a summary and poster. It needs an exact name match (and year, for films), so an unusual title gives nothing rather than the wrong poster. The app says when text or a poster came from a catalogue. Only titles that look like an episode or a dated film in the Movies category are sent; nothing else about you or the torrent is.

### Known limitation: bot-protected detail pages

`knaben.xyz` answers with an anti-bot challenge (HTTP 403), and the app does not try to get around it. Pirate Bay items skip it and use `apibay.org`, which answers home connections but refuses some cloud servers. New uploads can take hours to appear there, so an item without its own description is checked again when you open it at least two hours later. For other blocked sites:

1. Per-source **Detail page headers** (Sources → edit feed): paste a JSON object like `{"Cookie": "...", "User-Agent": "<same UA you used>"}` from a browser that already passed the challenge. These expire. They are sent only to the feed's own site and its subdomains, unless you list other sites under *Send only to*.
2. Use a feed that includes descriptions (many RSS/Torznab indexers do); images are extracted straight from the description.

Everything else in the detail screen (stats, tags, info hash, magnet, download folder) works without the page fetch.

## Activity log

Settings → Activity log shows what the server did in the background: feed checks, descriptions and images, show and film lookups, picks and clean-up. It keeps the last 5,000 entries across restarts, notes when the server crashed or was killed, and blanks keys in addresses so it can be copied and shared.

## API

All under `/api`, `Authorization: Bearer <token>` (or a passkey session cookie plus an `x-torrent-feed` header on writes), errors as `{error:{code,message}}`. See `server/src/routes.ts` for the authoritative list; it follows the handoff spec (`/items`, `/items/:id`, `/items/:id/download|hide|restore`, `/items/:id/cover`, `/images/:id`, `/sources[...]`, `/ingest/poll`, `/status`, `/settings`, `/maintenance/prune`) plus `POST /sources/test` for testing an unsaved feed and `POST /items/:id/refresh-details`. `/status?since=<ms>` returns `new_since`, which drives the "N new" pill (no SSE needed); add `&category=` to count one category. For `/items` and `/status`, `category=All` leaves out NSFW and no category means everything.

## Notes and deviations from the handoff

- **Web, not native**: the token, if used instead of a passkey, lives in `localStorage` (no Keychain in browsers), and haptics use `navigator.vibrate`, which works on Android but not iOS Safari.
- **Tab bar** instead of the specified `⋯`-only navigation: Feed, Picks, Sources, Settings, a separate Search button and a switch for NSFW images, floating at the bottom on phones and at the top on computers. The `⋯` menu holds Refresh feeds and the theme switch. Routes are hash-based, so the browser/OS back gesture closes the detail.
- **"Download to"** is a text field with your recent folders (Transmission's RPC can't list directories), defaulting to the folder in Settings.
- **Feed window**: "Today" shows new + sent items from the last 7 days (matching your Knaben `seen=604800`). Hiding is permanent until Undo; deleting old items (Sources → Database, off by default) removes items older than N days every 6 hours, except ones you sent.
- **Deleted items stay deleted**: the server remembers their hashes until no feed has listed them for 90 days.
- Not built (spec marks as optional/later): hand-written auto-hide/auto-download rules, SSE events, Torznab search (RSS poll only).
- Docker image build was not run locally (daemon was off); the server compiles and runs from `dist/`, and the web build is verified.
