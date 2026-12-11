# Bon Temps Boards

One live board for any gathering. An organizer creates a board for their
event or place; visitors scan a QR code, contribute from their phone — no
accounts, no app to install, no location permission — and it shows up on
the big screen seconds later.

Board #1 is the Eunice Cajun Mardi Gras Festival's "Where Y'All From" pin
map (Feb 5–9, 2027, downtown Eunice). Live at
https://bontempsboards.applifyhq.com (Cloudflare Pages, auto-deploys from
GitHub `main`).

## Pages

- `index.html` — home: board list, how it works, board types, the story.
- `about.html` — what Bon Temps Boards is, where it comes from, how boards work, who it&rsquo;s for. Static page, no JavaScript.
- `contact.html` — contact by email only: bontemps@applifyhq.com (forwards to the owner&rsquo;s Gmail). Static page, no JavaScript.
- `board.html?slug=eunice-mg27` — visitor check-in (hometown + optional
  name + optional note) and the live Leaflet map (US + world).
- `display.html?board=eunice-mg27` — the big downtown screen: live map,
  ticker, latest arrivals (newest 4, in two columns). The whole page
  fits on one screen (no scroll) on a standard flat-panel TV, and the
  map is the majority of the screen. The map is zoomed to the mainland
  US with state outlines. The right-hand column switches between the
  four stats (stacked full-width, "At a glance") and the slim "From
  farther away" list, cross-fading every 7 seconds — tap the column to
  flip it now. When there are no non-mainland check-ins the stats just
  stay put. Check-ins from outside the mainland US — including Alaska
  and Hawaii — appear in the list as text, auto-scrolling when it
  outgrows the space. The QR box shows "Scan to add your hometown" on
  one line, no URL underneath.
  The local sponsor slot is hidden for now (Dec 11) — the ad code is
  still in app.js, so restoring it is just re-adding the ad block to
  display.html. (Alaska/Hawaii inset maps were tried Dec 11 and removed
  the same day — they took up too much of the map.)
- `console.html?board=eunice-mg27` — organizer console, unlocked with a
  moderator code (no accounts).

## How moderation works (v1 decisions, Dec 4, 2026)

- Name + hometown go live immediately. Notes/shout-outs wait in the
  moderation queue until a moderator approves them.
- Ian Oliver is the first moderator. He can add more moderators (each with
  their own code) from the console. Codes are verified server-side through
  the `verify_moderator_code` RPC, which compares sha256 hashes — the codes
  themselves are never stored or readable through the API.
- Fresh pins for each year/edition, but all historical data is kept: pins
  belong to a board in an edition, and past editions stay in the database
  (see the console's History section).

## Backend

Supabase project "Bon Temps Boards" (ref `yumpoqjplcnrkzxrxner`, org
`ian@applifyhq.com's Org`, Free, us-east-1). Schema in
`supabase/001_schema.sql` — run it in the Supabase SQL Editor. It creates:

- `events` → `editions` → `boards` (one row per event / year / board)
- `pins` (live immediately; public insert)
- `contributions` (shout-outs / check-in notes; start `pending`, only
  `approved` rows are publicly readable)
- `board_moderators` (code hashes only — no public RLS policy; RPCs only)
- `ad_slots` (local sponsor slots for the display)

RLS: public read of live/approved data, public insert for pins and
pending contributions. All moderator writes go through SECURITY DEFINER
RPCs (`verify_moderator_code`, `get_pending_contributions`,
`approve_contribution`, `reject_contribution`, `delete_pin`,
`add_moderator`, `remove_moderator`, `list_moderators`, `add_ad_slot`,
`set_ad_active`, `delete_ad_slot`, `list_ad_slots`).

Seeded by the migration: event "Eunice Cajun Mardi Gras Festival",
edition 2027 (Feb 5–9, 2027), board "Where Y'All From"
(`eunice-mg27`), Ian Oliver as first moderator, one placeholder sponsor
slot ("Your Business Here").

## Hometown lookup

Nominatim (OpenStreetMap), no key. The app debounces input and enforces
the 1 request/second usage policy. No GPS or current-location capture —
visitors type where they're *from*.

## Deploy

Static site, no build step. Cloudflare Pages project `bon-temps-boards`
(source: GitHub `Io2k/bon-temps-boards`, branch `main`, auto-deploy).
Custom domain `bontempsboards.applifyhq.com` (DNS CNAME to
`bon-temps-boards.pages.dev` must exist in Cloudflare DNS).
