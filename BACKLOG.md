# Backlog

Log bugs and feature ideas here. Newest first within each section. Move finished items to "Done" with the date.

## Bugs

## Improvements
- Feed empty state should say "No feeds yet" with an "Add a feed" button when no sources exist (currently shows "Nothing here" + "Poll now", which does nothing without a source). Found 2026-10-03.
- Album covers for music items (e.g. MusicBrainz + Cover Art Archive); music from Pirate Bay has images only when the uploader links them.
- Search also matches HTML tags in descriptions (e.g. "div"); index plain text instead.
- `GET /sources` returns saved cookies in full; return only whether they are set.
- cheerio's `domutils` has open advisories (slow on deeply nested HTML). `load()` in `detailParser.ts` guards against it; upgrade when cheerio allows.

## Ideas (from the handoff, not built)
- Auto-hide / auto-download rules (regex, category, min seeders). Smart picks cover taste-based downloads; exact rules such as "always get new episodes of this show in 1080p" are not built.
- SSE `/events` for live "N new" updates (currently polls `/status?since=`).
- Torznab search (currently RSS poll only).
- Native-style haptics on iOS (not possible in Safari).

## Done
- 2026-12-31: Titles and descriptions are translated into English on the owner's Ollama, shown in small italics. Tested with the real `gemma4:e4b` on CPU; not yet on the RTX 3070. Search doesn't look in translations.
- 2026-12-28: Activity log in Settings: what the feeds, image, title, picks and clean-up jobs did, kept across restarts. The image task now waits 1 minute after a StashDB problem (longer if it goes on) instead of 15, and only for NSFW items.
- 2026-12-28: Drawn adult work, and adult items that suggest someone under 18, never get images, however they are opened; images saved earlier are deleted.
- 2026-12-28: Descriptions and images are fetched in the background for everything in the feed's 7 days, NSFW videos included, instead of when an item is opened. Opened items no longer wait behind background ones.
- 2026-12-28: Pull down on Today refreshes the feeds again. The 2026-10-03 freeze is avoided by claiming the touch before iOS scrolls and moving only an indicator, not the page. Tested with touch input in Chromium; awaiting an iPhone check.
- 2026-12-28: Pressing the current tab (Feed twice from elsewhere) goes back to the top.
- 2026-12-28: Eye button in the bar shows or hides images on NSFW cards, off by default and remembered per device. While on, images are looked up for cards that stay on screen, not only for opened items.
- 2026-12-28: NSFW images: performers are found anywhere in a title (after a site name, a year or other words), and screenshots that the uploader only links to (image host pages) are shown.
- 2026-12-27: NSFW images are also looked up when the uploader's page is blocked (1337x); before, a blocked page ended the visit.
- 2026-12-27: Sites with both an IPv4 and an IPv6 address that take over 250 ms to answer (StashDB, seen from Australia) can be reached; before, every connection ended in "fetch failed".
- 2026-12-27: Adult videos show their performers' photos (StashDB scene covers and performers with a key in Settings; otherwise Wikidata, well-known names only) when the uploader has no images. NSFW images show as soon as an item is opened, never on cards.
- 2026-12-27: Sent items stand out: a green frame and a solid "Sent" / "Downloaded" label on phone and computer cards, red for a Transmission error, and the same label in the version picker. Fixed the detail page's status button, which was blank for sent items. Tested in Chromium against a stand-in Transmission.
- 2026-12-27: Films come from Stremio's Cinemeta first (no account needed), with poster, backdrop, rating, genres and cast; Wikipedia fills in what it lacks. Known films are looked up again once after the update.
- 2026-12-27: Films without posters: Wikipedia lookups are paced and retried, incomplete replies no longer count as "no such film", and the plot is shown above the uploader's notes.
- 2026-12-27: Category filter on Today: a Show picker next to Sort, remembered per device. The top shelf and the "N new" count follow it. NSFW items only show when NSFW is picked (Search still finds them). Tested in Chromium at iPhone and desktop sizes.
- 2026-12-27: A feed's default category now also applies to items already stored (it only affected new ones), and there is an NSFW category: adult labels are filed there, and choosing it as a feed's default covers the whole feed and hides its previews.
- 2026-12-27: Smart picks: choice log, 0-100 score with a reason, "For you" order, Jellyfin history, Ollama embeddings on the GPU, practice mode, and auto-download per category once proven. Tested against real Jellyfin 12.4, Transmission and Ollama 0.40 (on CPU); not yet on the RTX 3070.
- 2026-12-27: Security review fixes: token guess limit can't be dodged with a fake `X-Forwarded-For`, example token ignored, saved cookies only go to listed sites, private addresses in IPv6 form blocked, hardening headers, package updates, pinned build actions.
- 2026-12-27: Bug fixes: Undo leaves torrents alone that Transmission already had and reports failures; Undo after dismissing a sent item; numeric (Torznab) categories; "N new" count; automatic deletion of old items (off by default), which stay deleted; Settings folder used on the detail page; image loading capped; opened item jumps the queue.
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
