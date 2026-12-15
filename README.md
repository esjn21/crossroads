# Crossroads

The web app for Crossroads (CR), the young adult community of Pilgrim Community Church in Toronto. English by default, Korean on request.

Live at https://esjn21.github.io/crossroads/

## What is here

- `index.html`: the whole app (screens, styles and script in one file)
- `sw.js`: the part that shows notifications on a phone
- `manifest.webmanifest`, `icons/`: name, colors and icons used when the app is added to a phone's Home Screen
- `data/`: the list of Sunday service videos, refreshed every hour by `.github/workflows/sync-youtube.yml`
- `worker/`: the Crossroads API, a small Cloudflare Worker that Cloudflare redeploys whenever this repository changes

## How content gets into the app

- **Sunday videos**: read from the church YouTube channel every hour.
- **Announcements, praise sets, cell guides**: copied from three Discord channels once a minute (`announcements`, `weekly-praise`, `worship-resources`). The channel names are set in `worker/wrangler.jsonc`.
- **Announcements** from the last three months are tidied by Cloudflare's AI into a title, a short summary and the facts (when, where, cost, deadline, links) in English and Korean. Repeats of one announcement are folded into its fullest version, and items whose date has passed move under "Earlier". The original post stays one tap away.
- Names of authors, mentions, phone numbers and e-mail addresses are never copied out of Discord. From the forum channel only posts whose title starts with a date (`2026/12/20 ...`) are shared.

## Notifications

People turn notifications on in the app (More, Install and notifications). A notification goes out for a new announcement, praise set, cell guide or service video. Nothing is sent between 11 PM and 8 AM Toronto time; what is posted at night goes out at 8 AM.

The server keeps only an address issued by Apple, Google or Mozilla for each subscribed device and the topics it asked for. No names or contact details. The signing keys are created by the server itself and never leave Cloudflare.

`https://crossroads-api.esjn21.workers.dev/api/health` shows what is connected and how the last notifications went.

## Secrets

The Discord bot token is a secret in the Cloudflare dashboard. It is never written in this repository.
