// Keeps data/services.json in step with the Crossroads x BLVD YouTube channel.
// Run by .github/workflows/sync-youtube.yml. No dependencies, no API key:
// it reads the channel's public Atom feed.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const CHANNEL = 'UC9U5tpI4JOZ0GggutRH28qg';
// The "UULV" list holds only the channel's live streams. If YouTube does not
// serve a feed for it, fall back to the feed of everything the channel uploads.
const FEEDS = [
  { source: 'live', url: `https://www.youtube.com/feeds/videos.xml?playlist_id=UULV${CHANNEL.slice(2)}` },
  { source: 'uploads', url: `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL}` },
];
const DATA = new URL('../data/', import.meta.url);
const KEEP = 300;

const decode = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&amp;/g, '&');
const pick = (xml, re) => (xml.match(re) || [])[1];

// The channel makes a service public late Sunday or early Monday (Toronto time),
// so the service day is the Sunday on or before the day the video was published.
const torontoDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' });
export function serviceSunday(iso) {
  const [y, m, d] = torontoDay.format(new Date(iso)).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() - t.getUTCDay());
  return t.toISOString().slice(0, 10);
}

export function parseFeed(xml) {
  return xml.split('<entry>').slice(1).map((e) => {
    const views = pick(e, /<media:statistics[^>]*\bviews="(\d+)"/);
    return {
      id: pick(e, /<yt:videoId>([\w-]{11})<\/yt:videoId>/),
      title: decode(pick(e, /<title>([\s\S]*?)<\/title>/) || '').trim(),
      published: pick(e, /<published>([^<]+)<\/published>/),
      // A stream nobody has watched yet is most likely scheduled, not finished.
      watched: views === undefined ? undefined : Number(views) > 0,
      short: /<link[^>]+href="[^"]*\/shorts\//.test(e),
    };
  }).filter((v) => v.id && v.title && v.published && !v.short).map(({ short, ...v }) => v);
}

export function merge(existing, fresh, source) {
  const byId = new Map(existing.map((v) => [v.id, v]));
  for (const v of fresh) byId.set(v.id, { ...byId.get(v.id), ...v, source });
  return [...byId.values()]
    .map((v) => (v.service ? v : { ...v, service: serviceSunday(v.published) }))
    .sort((a, b) => (a.published < b.published ? 1 : a.published > b.published ? -1 : 0))
    .slice(0, KEEP);
}

async function readJson(url, fallback) {
  try { return JSON.parse(await readFile(url, 'utf8')); } catch { return fallback; }
}
async function writeIfChanged(url, value) {
  const next = JSON.stringify(value, null, 2) + '\n';
  let prev = null;
  try { prev = await readFile(url, 'utf8'); } catch {}
  if (prev === next) return false;
  await writeFile(url, next);
  return true;
}

async function main() {
  await mkdir(DATA, { recursive: true });
  const servicesUrl = new URL('services.json', DATA);
  const statusUrl = new URL('sync-status.json', DATA);
  const current = await readJson(servicesUrl, { items: [] });
  const tried = [];
  for (const feed of FEEDS) {
    try {
      const res = await fetch(feed.url, { headers: { 'user-agent': 'crossroads-sync (+https://github.com/esjn21/crossroads)' } });
      if (!res.ok) { tried.push(`${feed.source}: HTTP ${res.status}`); continue; }
      const fresh = parseFeed(await res.text());
      if (!fresh.length) { tried.push(`${feed.source}: no entries`); continue; }
      const items = merge(current.items || [], fresh, feed.source);
      const changed = await writeIfChanged(servicesUrl, { channel: CHANNEL, items });
      // The status file changes only when the outcome changes, so it does not add a commit every hour.
      await writeIfChanged(statusUrl, { ok: true, source: feed.source, tried });
      console.log(`${feed.source}: ${fresh.length} in feed, ${items.length} kept, ${changed ? 'updated' : 'no change'}`);
      return;
    } catch (err) {
      tried.push(`${feed.source}: ${err.message}`);
    }
  }
  await writeIfChanged(statusUrl, { ok: false, tried });
  console.error('No feed could be read:', tried.join('; '));
  process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
