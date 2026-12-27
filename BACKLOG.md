# Backlog

Log bugs and feature ideas here. Newest first within each section. Move finished items to "Done" with the date.

## Bugs

## Improvements
- Feed empty state should say "No feeds yet" with an "Add a feed" button when no sources exist (currently shows "Nothing here" + "Poll now", which does nothing without a source). Found 2026-10-03.
- Album covers for music items (e.g. MusicBrainz + Cover Art Archive); music from Pirate Bay has images only when the uploader links them.
- Pruned items that are still in a feed reappear as new; consider a tombstone for pruned/hidden hashes.
- Films have no backdrop, rating or genres (Wikipedia gives only a poster); TMDB would, but needs a free API key.

## Ideas (from the handoff, not built)
- Auto-hide / auto-download rules (regex, category, min seeders).
- SSE `/events` for live "N new" updates (currently polls `/status?since=`).
- Torznab search (currently RSS poll only).
- Native-style haptics on iOS (not possible in Safari).

## Done
- 2026-12-27: Design refresh: posters, clean names and ratings, one card per episode or film with a version picker, a popular shelf, a new detail page, download progress, a poster grid on computers, and an Anime category. Tested in Chromium at iPhone and desktop sizes; not yet on a real iPhone.
- 2026-12-27: Pirate Bay descriptions, linked images and file lists via apibay.org, with a later re-check for torrents it doesn't list yet.
- 2026-12-27: Auto-deploy now tests and boots the image before publishing it, and Settings shows the running build (commit).
- 2026-12-27: Sources can be marked NSFW in the feed editor; the detail page then keeps that source's images hidden (and unfetched by the browser) until tapped. Items listed by several sources count as NSFW if any of them is marked. `/items` and `/items/:id` return `nsfw`, so any new thumbnail UI should respect it.
- 2026-12-27: Passkey sign-in, with a sign-in screen and passkey management in Settings. The API token remains for first sign-in and recovery. Tested with Chromium's virtual authenticator over HTTPS behind a proxy; not yet tried on a real phone.
- 2026-12-27: Descriptions, images and file lists: Nyaa and Tokyo Toshokan pages parsed, file lists from .torrent files, TVmaze/Wikipedia fallback for blocked pages.
- 2026-10-03: Auto-deploy: GitHub Actions builds an amd64 image to GHCR on push to main; watchtower on TrueNAS pulls and redeploys. Confirmed working.
- 2026-10-03: Replaced the Today category chips with a Sort picker (Newest, Most seeders, Most leechers, Title A–Z); choice is remembered. Server `/items` takes `sort` with stable keyset paging. "By description" was implemented as title A–Z. Awaiting a phone check.
- 2026-10-03: Added an ascending/descending toggle (↑/↓ button next to the Sort picker); picking a sort resets to its natural direction (title A–Z, others high-to-low). `/items` takes `order=asc|desc`.
- 2026-10-03: Pull-to-refresh froze halfway on Edge/iOS; replaced with a "Refresh feeds" item in the ⋯ menu that toasts "N new items added" / "No new items" / failure. Confirmed on iPhone.
- 2026-10-03: Feed list was wider than the iPhone screen and drifted sideways (`overflow-x: clip` on html/body, closed menu `visibility: hidden`). Confirmed on iPhone.
- 2026-10-03: Initial build: backend, web app, Docker image, TrueNAS deploy YAML.
