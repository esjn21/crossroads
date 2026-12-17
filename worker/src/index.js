// Crossroads API: the small server behind the app.
//
// Every minute it reads the Discord channels named in wrangler.jsonc and keeps a copy of their
// recent posts. The app reads that copy from /api/feed. /api/status says what is connected.
// The bot token never leaves Cloudflare: it is a secret named DISCORD_TOKEN, set in the dashboard.

const BUILD = 20;          // raised with each change, so /api/health shows which version is live
const DISCORD = 'https://discord.com/api/v10';
const POSTS_PER_CHANNEL = 30;
const HOUR = 60 * 60 * 1000;
// In these sections one piece of writing may arrive as several messages in a row (Discord caps a
// message at 2,000 characters), so messages sent by one person within ten minutes are joined.
const JOINED_SECTIONS = ['cell'];
const JOIN_WINDOW = 10 * 60 * 1000;
// Discord turns an over-long message into a text file. Files like that are read and shown as text.
const TEXT_FILE_LIMIT = 200 * 1024;
// A forum channel holds posts, each with a title and its own thread of messages.
const FORUM_TYPES = [15, 16];
const FORUM_POSTS = 20;
// The newest forum posts are re-read every minute so that edits show up; older ones only when they change.
const FRESH_FORUM_POSTS = 3;
// A forum can hold many kinds of posts. Only posts whose title fits the section's rule leave Discord.
// Cell guides are titled with their Sunday first: "2026/12/20 John 3:22-36 <This Joy of Mine>".
// A section with no rule here shares nothing from a forum.
const FORUM_TITLE_RULES = {
  cell: /^\s*\d{4}[\/.\-]\d{1,2}[\/.\-]\d{1,2}(\s|$)/,
};

// Announcements are tidied by an AI model into a steady shape: a short title, a one or two sentence
// summary in English and Korean, and the date, place, cost, deadline and links when the post has them.
// Each post is sent to the model once (and again only if the post is edited). The original always stays.
const AI_SECTIONS = ['announcements'];
const AI_MODELS = ['@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash'];
const AI_VERSION = 4;      // raise this to have every post tidied again
const AI_PER_RUN = 2;      // posts sent to the model per minute
const AI_TRIES = 2;        // after that a post is tried once more a day
// Only the last three months of announcements are shared and tidied, though the newest few always stay.
const NEWS_DAYS = 92;
const NEWS_MINIMUM = 5;

// Push notifications. A notification is sent for a new announcement, praise set, cell guide or
// service video. Phones are only nudged ("something is new"); the app then reads what is new from
// /api/notices, so nothing has to be encrypted here and no personal data is kept: a subscription
// is an address handed out by Apple, Google or Mozilla, plus the topics that phone asked for.
const PUSH_TOPICS = ['news', 'sunday', 'praise', 'cell', 'admin'];   // admin: "the app has a problem", for leaders who ask for it
const PUSH_PER_RUN = 15;           // phones nudged per minute
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
// Nothing is sent between 11 PM and 8 AM Toronto time: what arrives at night goes out at 8 in the morning.
const QUIET_FROM = 23;
const QUIET_UNTIL = 8;
const SETTLE = 75 * 1000;          // a notice is readable everywhere before phones are told about it
const NOTICE_FRESH = 48 * HOUR;    // only things posted in the last two days are announced
const NOTICE_KEEP = 7 * 24 * HOUR;
// Announcements posted close together go out as one notification: it is sent once fifteen minutes
// have passed without a new post (or forty-five minutes after the first one, whichever comes first).
const NEWS_BUNDLE = 15 * 60 * 1000;
const NEWS_BUNDLE_MAX = 45 * 60 * 1000;
// If the Discord channels cannot be read for this long, phones with "App problems" on are told.
const ALERT_AFTER = 30 * 60 * 1000;
// An announcement without a date stops being current this many days after it was last posted.
const UNDATED_DAYS = 28;
const APP_URL = 'https://esjn21.github.io/crossroads/';
const SERVICES_URL = 'https://raw.githubusercontent.com/esjn21/crossroads/main/data/services.json';

// ---------- small helpers ----------

function corsHeaders(origin) {
  const headers = { 'Vary': 'Origin' };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

function json(body, status, origin) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
  });
}

async function readJson(env, key, fallback) {
  try {
    const value = await env.STORE.get(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

// Channels to show in the app: { section: "channel name or id" }, empty values ignored.
export function wantedChannels(env) {
  let raw = env.CHANNELS || {};
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = {}; } }
  return Object.entries(raw)
    .map(([section, value]) => [section, String(value || '').trim().replace(/^#/, '')])
    .filter(([, value]) => value);
}

// ---------- Discord ----------

// The bot token. The secret should be named DISCORD_TOKEN, but close spellings are accepted
// (discord_token, Discord Bot Token, BOT_TOKEN) and stray spaces around the value are removed.
export function tokenName(env) {
  if (typeof env.DISCORD_TOKEN === 'string' && env.DISCORD_TOKEN.trim()) return 'DISCORD_TOKEN';
  return Object.keys(env).find((k) => typeof env[k] === 'string' && env[k].trim() && /^\s*(discord[\s_-]*)?(bot[\s_-]*)?token\s*$/i.test(k)) || null;
}
export function botToken(env) {
  const name = tokenName(env);
  return name ? env[name].trim().replace(/^Bot\s+/i, '') : '';
}

// How many single-letter edits separate two names. Used to suggest a channel when a name is slightly off.
function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

async function discord(env, path) {
  const res = await fetch(DISCORD + path, {
    headers: { 'Authorization': `Bot ${botToken(env)}`, 'User-Agent': 'CrossroadsApp (https://github.com/esjn21/crossroads, 1.0)' },
  });
  if (!res.ok) {
    const hint = { 401: 'the bot token is wrong', 403: 'the bot cannot see this', 404: 'not found', 429: 'too many requests' }[res.status] || 'request failed';
    const err = new Error(`Discord answered ${res.status} (${hint})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Turns the configured names or ids into { section: { id, name, guild } }. Kept for six hours.
async function resolveChannels(env, wanted) {
  const sig = 'v2:' + JSON.stringify(wanted);
  const saved = await readJson(env, 'channels', null);
  if (saved && saved.sig === sig && Date.now() - Date.parse(saved.at) < 6 * HOUR) return saved.map;

  const map = {};
  const byName = wanted.filter(([, value]) => !/^\d{16,21}$/.test(value));
  let listed = null;
  if (byName.length) {
    let guildId = String(env.GUILD_ID || '').trim();
    if (!guildId) {
      const guilds = await discord(env, '/users/@me/guilds');
      if (guilds.length === 0) throw new Error('The bot has not been invited to a server yet');
      if (guilds.length > 1) throw new Error('The bot is in more than one server, so GUILD_ID must be set');
      guildId = guilds[0].id;
    }
    listed = (await discord(env, `/guilds/${guildId}/channels`)).map((c) => ({ id: c.id, name: c.name, guild: guildId, type: c.type }));
  }
  for (const [section, value] of wanted) {
    if (/^\d{16,21}$/.test(value)) {
      const c = await discord(env, `/channels/${value}`);
      map[section] = { id: c.id, name: c.name, guild: c.guild_id, type: c.type };
    } else {
      const want = value.toLowerCase();
      const hit = listed.find((c) => c.name.toLowerCase() === want);
      const close = hit ? [] : listed.map((c) => c.name).filter((n) => distance(n.toLowerCase(), want) <= 3).slice(0, 3);
      map[section] = hit || { missing: value, close };
    }
  }
  await env.STORE.put('channels', JSON.stringify({ sig, at: new Date().toISOString(), map }));
  return map;
}

// Phone numbers and e-mail addresses are not passed on, wherever they appear.
const PHONE = /(?:\+?1[\s.-]?)?(?:\(\d{3}\)\s?|\b\d{3}[\s.-])\d{3}[\s.-]\d{4}\b/g;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const scrub = (s) => String(s || '').replace(PHONE, '(number on Discord)').replace(EMAIL, '(email on Discord)');

// Discord writes mentions and custom emoji as codes. Members' names never leave Discord:
// mentions of people, roles and @everyone are removed, and other codes are made readable.
export function tidyText(message) {
  return String(message.content || '')
    .replace(/<@[!&]?\d+>/g, '')
    .replace(/@(everyone|here)\b/g, '')
    .replace(/<#\d+>/g, '#channel')
    .replace(/<a?:(\w+):\d+>/g, ':$1:')
    .replace(PHONE, '(number on Discord)')
    .replace(EMAIL, '(email on Discord)')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([,.!?])/g, '$1')
    .replace(/^[ \t]+$/gm, '')
    .trim();
}

// What the app needs from one Discord message. The author's name is left out on purpose.
export function toPost(message, channel) {
  return {
    id: message.id,
    at: message.timestamp,
    edited: message.edited_timestamp || null,
    pinned: Boolean(message.pinned),
    text: tidyText(message),
    files: (message.attachments || []).map((a) => ({
      name: a.filename, url: a.url, type: a.content_type || '', size: a.size || 0, width: a.width || null, height: a.height || null,
    })),
    links: (message.embeds || []).filter((e) => e.url).map((e) => ({
      url: e.url, title: e.title || '', site: (e.provider && e.provider.name) || '', image: (e.thumbnail && e.thumbnail.url) || '',
    })),
    url: `https://discord.com/channels/${channel.guild}/${channel.id}/${message.id}`,
  };
}

// Joins messages that belong together. Discord lists newest first; the result keeps that order,
// with each joined post reading top to bottom in the order it was written.
export function joinRuns(messages) {
  const out = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    const sameAuthor = last && last.author && m.author && last.author.id === m.author.id;
    if (sameAuthor && Date.parse(last.timestamp) - Date.parse(m.timestamp) <= JOIN_WINDOW) {
      out[out.length - 1] = {
        ...last,
        id: m.id,
        timestamp: m.timestamp,
        edited_timestamp: last.edited_timestamp || m.edited_timestamp || null,
        content: [m.content, last.content].filter(Boolean).join('\n\n'),
        attachments: [...(m.attachments || []), ...(last.attachments || [])],
        embeds: [...(m.embeds || []), ...(last.embeds || [])],
        mentions: [...(m.mentions || []), ...(last.mentions || [])],
        pinned: Boolean(last.pinned || m.pinned),
      };
    } else {
      out.push(m);
    }
  }
  return out;
}

const isTextFile = (f) => (/^text\//i.test(f.type) || /\.(txt|md)$/i.test(f.name)) && f.size <= TEXT_FILE_LIMIT;

// Moves the words of attached text files into the post itself. A post that was already read
// (same id, same edit time) is reused, so each file is fetched only once.
async function inlineTextFiles(post, before) {
  if (!post.files.some(isTextFile)) return post;
  if (before && before.inlined && before.edited === post.edited && before.inlined === post.files.filter(isTextFile).map((f) => f.name + f.size).join('|')) {
    return { ...post, text: before.text, files: post.files.filter((f) => !isTextFile(f)), inlined: before.inlined };
  }
  const parts = [post.text];
  for (const f of post.files.filter(isTextFile)) {
    try {
      const res = await fetch(f.url);
      if (res.ok) parts.push((await res.text()).trim());
    } catch { /* leave this file out of the text; it stays downloadable next time */ }
  }
  return {
    ...post,
    text: parts.filter(Boolean).join('\n\n'),
    inlined: post.files.filter(isTextFile).map((f) => f.name + f.size).join('|'),
    files: post.files.filter((f) => !isTextFile(f)),
  };
}

// Reads a forum channel: one post per thread, newest first. The post is the title plus everything
// its author wrote in the thread; replies from other people are left out.
async function readForum(env, channel, earlier, refreshAll, titleRule) {
  if (!titleRule) return [];
  const active = await discord(env, `/guilds/${channel.guild}/threads/active`);
  let threads = (active.threads || []).filter((t) => t.parent_id === channel.id);
  try {
    const archived = await discord(env, `/channels/${channel.id}/threads/archived/public?limit=25`);
    threads = threads.concat(archived.threads || []);
  } catch { /* older, archived posts are skipped when the bot may not list them */ }
  // Posts that do not fit the rule are never opened.
  threads = threads.filter((t) => titleRule.test(String(t.name || '')));
  threads.sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
  const posts = [];
  for (const [i, thread] of threads.slice(0, FORUM_POSTS).entries()) {
    const before = earlier.get(thread.id);
    if (before && !refreshAll && i >= FRESH_FORUM_POSTS && before.last === thread.last_message_id) { posts.push(before); continue; }
    const messages = await discord(env, `/channels/${thread.id}/messages?limit=50`);
    const own = messages.filter((m) => (m.type === 0 || m.type === 19) && m.author && m.author.id === thread.owner_id).reverse();
    if (!own.length) continue;
    const post = toPost({
      ...own[0],
      id: thread.id,
      content: own.map((m) => m.content).filter(Boolean).join('\n\n'),
      attachments: own.flatMap((m) => m.attachments || []),
      embeds: own.flatMap((m) => m.embeds || []),
      edited_timestamp: own.map((m) => m.edited_timestamp).filter(Boolean).sort().pop() || null,
    }, channel);
    post.title = String(thread.name || '').trim();
    post.last = thread.last_message_id || null;
    post.url = `https://discord.com/channels/${channel.guild}/${thread.id}`;
    posts.push(await inlineTextFiles(post, before));
  }
  return posts;
}

// ---------- AI tidy-up of announcements ----------

const AI_SYSTEM = `You edit announcements for the app of Crossroads (CR), a church young adult group in Toronto.
Turn ONE Discord post into clean bulletin items.

Answer in exactly this plain form, one block per item, and nothing else. Every line is "name: value" on one line.

ITEM
title_en: Fall Picnic
title_ko: 가을 소풍
summary_en: An afternoon of food and games at the park. Bring a friend.
summary_ko: 공원에서 음식과 게임을 함께하는 오후입니다. 친구와 함께 오세요.
when: Oct 3, 2 PM
where: High Park
cost: $10
deadline: Sep 27
link: Sign-up form | 참가 신청 | https://example.com/form

Rules:
- One ITEM per separate announcement. A weekly digest with numbered entries becomes one ITEM for each numbered entry: never skip an entry, even a short one. A short single message is one ITEM.
- title_en: 2 to 6 words, a plain noun phrase such as "Christmas Party RSVP". No emoji, no date, no exclamation mark.
- If the post gives the event or programme its own name (for example "Q&S" or "Saturdays with OhMok"), keep that name as the title, in title_ko too.
- title_ko: the natural Korean for the same title.
- Keep these names in English everywhere, also inside Korean text: Crossroads, CR, BLVD, Pilgrim, Discord, OhMok, RSVP, Q&S.
- summary_en: one or two plain sentences with what a member needs to know or do. Do not repeat the title.
- summary_ko: the same in natural, polite Korean. If the post already says it in Korean, keep its wording.
- when, where, cost, deadline: copy what the post says, short and in English, for example "Dec 26, 6 PM". Leave the value empty when the post does not say, like "cost:". Never work out a date, year or weekday that is not written in the post.
- link: one line for each web address in the post that belongs to the item, as: English label | Korean label | the address copied exactly. Labels are short actions such as "RSVP form" and "참석 신청". No link line when the item has no address. Never invent an address.
- Leave out greetings, emoji, mentions, phone numbers and e-mail addresses.
- Use only what the post says. If the post has nothing a member could use, answer with the single word NONE.`;

// Models answer in a few different envelopes. Pull the text out of whichever one came back.
function aiText(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  if (result.response !== undefined && result.response !== null) return typeof result.response === 'string' ? result.response : JSON.stringify(result.response);
  const message = result.choices && result.choices[0] && result.choices[0].message;
  if (message) return typeof message.content === 'string' ? message.content : JSON.stringify(message.parsed || message.content || '');
  if (typeof result.output_text === 'string') return result.output_text;
  return JSON.stringify(result);
}
export function looseJson(text) {
  const cleaned = String(text).replace(/<think>[\s\S]*?<\/think>/g, '');
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const a = cleaned.indexOf('{'), b = cleaned.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(cleaned.slice(a, b + 1)); } catch { /* not JSON */ } }
  return wholeItems(cleaned);
}
// A long answer can be cut off in the middle. The items that arrived whole are kept.
function wholeItems(text) {
  const label = text.indexOf('"items"');
  const start = label < 0 ? -1 : text.indexOf('[', label);
  if (start < 0) return null;
  const items = [];
  let depth = 0, inString = false, escaped = false, from = -1;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (inString) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === '{') { if (depth === 0) from = i; depth++; }
    else if (c === '}') { depth--; if (depth === 0 && from >= 0) { try { items.push(JSON.parse(text.slice(from, i + 1))); } catch { /* skip */ } from = -1; } }
    else if (c === ']' && depth === 0) break;
  }
  return items.length ? { items } : null;
}

// Reads the line-by-line answer. Returns the items, [] for NONE, or null when nothing could be read.
const ITEM_FIELDS = ['title_en', 'title_ko', 'summary_en', 'summary_ko', 'when', 'where', 'cost', 'deadline'];
export function readItems(text) {
  const cleaned = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```[a-z]*/gi, '');
  const items = [];
  let cur = null;
  for (const raw of cleaned.split('\n')) {
    const line = raw.trim().replace(/^[-*•]\s+/, '').replace(/^\*\*([a-z_ ]+?)\*\*\s*:/i, '$1:').replace(/^\*\*([a-z_ ]+?):\*\*/i, '$1:');
    if (/^(#+\s*)?(\*\*)?ITEM\b/i.test(line) || /^-{3,}$/.test(line)) { cur = { links: [] }; items.push(cur); continue; }
    const m = /^([a-z_]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key !== 'link' && key !== 'links' && !ITEM_FIELDS.includes(key)) continue;
    // A second title without an ITEM line before it still starts a new item.
    if (!cur || (key === 'title_en' && cur.title_en !== undefined)) { cur = { links: [] }; items.push(cur); }
    if (key === 'link' || key === 'links') {
      const parts = value.split('|').map((s) => s.trim()).filter(Boolean);
      const url = parts.find((s) => /^https?:\/\//i.test(s));
      if (url) { const labels = parts.filter((s) => s !== url); cur.links.push({ label_en: labels[0] || '', label_ko: labels[1] || labels[0] || '', url }); }
    } else if (cur[key] === undefined) {
      cur[key] = value;
    }
  }
  const whole = items.filter((item) => item.title_en);
  if (whole.length) return whole;
  if (/^\W*NONE\W*$/i.test(cleaned.trim())) return [];
  // Some models answer in JSON whatever they are told.
  const parsed = looseJson(cleaned);
  return parsed && Array.isArray(parsed.items) ? parsed.items : null;
}
// How many numbered entries a post has ("1. ...", "**2. ...**"). A tidy answer must not have fewer items.
export function numberedEntries(text) {
  return String(text || '').split('\n').filter((line) => /^\s*(\*\*|__)?\d{1,2}[.)]\s+\S/.test(line)).length;
}

// ---------- announcements written in the CR format (read without AI) ----------
//
// Most announcements follow one shape: a bold title, then short lines such as "When: Dec 26, 6 PM".
// A weekly digest numbers several of them. Posts like that are read here, line by line, so they show
// as tidy cards at once and keep doing so whenever the AI model is unavailable.

const HANGUL = /[\uac00-\ud7a3]/;
const mostlyKorean = (s) => { const ko = (s.match(/[\uac00-\ud7a3]/g) || []).length; return ko > 0 && ko >= (s.match(/[A-Za-z]/g) || []).length; };
const noEmoji = (s) => String(s).replace(/[\p{Extended_Pictographic}\u200d\ufe0f\u20e3]/gu, '').replace(/\s+/g, ' ').replace(/\s+\)/g, ')').replace(/\(\s*\)/g, '').trim();
const noMarks = (s) => String(s).replace(/\*\*|__|~~|`/g, '');
const DATE_WORDS = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?';
const DAY_WORDS = '(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*';
const FIELD_LABELS = [
  ['both', /^(time|when)\s*(&|and)\s*(location|place|where)$/i],
  ['when', /^(when|date|dates|day|time|date\s*(&|and)\s*time|time\s*(&|and)\s*date)$/i],
  ['where', /^(where|location|place|venue|address)$/i],
  ['deadline', /^(deadline|rsvp deadline|rsvp by|due|due date|sign[- ]?up by|register by|registration deadline)$/i],
  ['cost', /^(cost|price|admission|fee|fees|registration fee|tickets?)$/i],
  ['link', /^(link|links|rsvp|sign[- ]?up|register|registration|form|website)$/i],
];
const EMOJI_FIELDS = [
  ['when', /^(?:📅|🗓|📆|⏰|🕰|⌚|[\u{1F550}-\u{1F567}])/u], ['where', /^(?:📍|📌|🏠|🏢|🗺)/u],
  ['cost', /^(?:💵|💰|💲|🎟|🎫)/u], ['deadline', /^(?:⏳|⌛)/u], ['link', /^🔗/u],
];

function linkWords(url, label) {
  const l = noEmoji(noMarks(label || ''));
  if (l && !/^https?:/i.test(l)) {
    const ko = /rsvp/i.test(l) ? '참석 신청' : /book/i.test(l) ? '시간 예약' : /sign\s*-?up|register/i.test(l) ? '신청하기' : /form|survey|feedback/i.test(l) ? '설문 열기' : l;
    return { label_en: l, label_ko: ko };
  }
  if (/forms\.gle|docs\.google\.com\/forms/i.test(url)) return { label_en: 'Open form', label_ko: '설문 열기' };
  if (/calendar\.(app\.)?google/i.test(url)) return { label_en: 'Book a time', label_ko: '시간 예약' };
  if (/youtu\.?be/i.test(url)) return { label_en: 'Watch', label_ko: '영상 보기' };
  return { label_en: 'Open link', label_ko: '링크 열기' };
}

function newEntry(title) {
  let en = noEmoji(noMarks(title)).replace(/[:：\-–\s]+$/, '').replace(/[!.]+$/, '').trim();
  let ko = '';
  const halves = en.split(/\s+\/\s+/);
  if (halves.length === 2 && HANGUL.test(halves[1]) && !HANGUL.test(halves[0])) { en = halves[0]; ko = halves[1]; }
  const paren = /^(.*\S)\s*\(([^()]*[\uac00-\ud7a3][^()]*)\)$/.exec(en);
  if (!ko && paren && !HANGUL.test(paren[1])) { en = paren[1]; ko = paren[2]; }
  // A TITLE IN CAPITALS is set in ordinary title case; CR's own short names keep their capitals.
  if (en === en.toUpperCase() && /[A-Z]{4,}/.test(en)) {
    en = en.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())
      .replace(/\bCr\b/g, 'CR').replace(/\bBlvd\b/g, 'BLVD').replace(/\bRsvp\b/g, 'RSVP').replace(/\bQ&s\b/g, 'Q&S').replace(/\bKosta\b/g, 'KOSTA');
  }
  return { title_en: en, title_ko: ko, when: [], where: '', cost: [], deadline: '', links: [], details: [], group: '', costOpen: false };
}

const looksLikeWhen = (s) => s.length <= 48 && (
  new RegExp(`^(?:${DAY_WORDS},?\\s+)?${DATE_WORDS}\\b`, 'i').test(s) ||
  new RegExp(`^(?:every|each)\\s+${DAY_WORDS}\\b`, 'i').test(s) ||
  new RegExp(`^${DAY_WORDS}\\s*@\\s*\\d`, 'i').test(s));

function addLine(entry, rawLine) {
  let line = rawLine.trim().replace(/^[-*•]\s+/, '');
  // Links written the Discord way: [label](address).
  line = line.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (whole, label, url) => { entry.links.push({ url, ...linkWords(url, label) }); return ''; }).trim();
  if (!line) return;
  // A bold line on its own inside an entry names a sub-group, such as "EM x KM".
  if (/^(\*\*|__)[^*_]+(\*\*|__)$/.test(line) && !/[:：]/.test(line)) { entry.group = noEmoji(noMarks(line)); entry.costOpen = false; return; }
  line = noMarks(line).trim();
  let kind = '', value = noEmoji(line), label = '';
  for (const [name, rule] of EMOJI_FIELDS) if (rule.test(line)) { kind = name; break; }
  const labelled = /^([A-Za-z][A-Za-z &\/'-]{0,30})[:：]\s*(.*)$/.exec(value);
  if (!kind && labelled && !labelled[2].startsWith('//')) {
    label = labelled[1].trim();
    const found = FIELD_LABELS.find(([, rule]) => rule.test(label));
    if (found) { kind = found[0]; value = labelled[2].trim(); }
    else if (entry.costOpen && /\$|\bfree\b/i.test(labelled[2])) { entry.cost.push(`${label} ${labelled[2].trim()}`); return; }
  }
  entry.costOpen = false;
  // Web addresses written out in full.
  for (const url of value.match(/https?:\/\/[^\s<>)\]]+/g) || []) {
    const clean = url.replace(/[.,!?]+$/, '');
    if (!entry.links.some((l) => l.url === clean)) entry.links.push({ url: clean, ...linkWords(clean, kind === 'link' && !/^(link|links|website)$/i.test(label) ? label : '') });
  }
  value = value.replace(/https?:\/\/[^\s<>)\]]+/g, '').replace(/\s+/g, ' ').replace(/^[\s\-–]+|[\s\-–:]+$/g, '').trim();
  if (kind === 'link' || !value) { if (kind === 'cost' && !value) entry.costOpen = true; return; }
  if (kind === 'when') entry.when.push({ group: entry.group, text: value });
  else if (kind === 'where') entry.where = value;
  else if (kind === 'deadline') entry.deadline = value;
  else if (kind === 'cost') entry.cost.push(value);
  else if (kind === 'both') {
    const split = /^(.*?\d\s*(?:am|pm))\s*(?:at|@|,)\s+(.+)$/i.exec(value);
    if (split) { entry.when.push({ group: entry.group, text: split[1] }); entry.where = split[2].replace(/^[a-z]/, (c) => c.toUpperCase()); }
    else entry.details.push(`${label}: ${value}`);
  }
  else if (looksLikeWhen(value)) entry.when.push({ group: entry.group, text: value });
  else entry.details.push(value);
}

// Keeps a summary short: whole sentences up to the limit.
function brief(text, max) {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const stop = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '), head.lastIndexOf('다. '), head.lastIndexOf('요. '));
  return stop > max * 0.4 ? head.slice(0, stop + 1) : head.trimEnd() + '…';
}

function finishEntry(entry) {
  const groups = [];
  for (const part of entry.when) {
    const last = groups[groups.length - 1];
    if (last && last.group === part.group) last.parts.push(part.text); else groups.push({ group: part.group, parts: [part.text] });
  }
  let when = groups.map((g) => (g.group && groups.length > 1 ? `${g.group}: ` : '') + g.parts.join(', ')).join('; ');
  const en = entry.details.filter((d) => !mostlyKorean(d)), ko = entry.details.filter(mostlyKorean);
  // A date written inside a sentence ("on Saturday, October 24") still counts.
  if (!new RegExp(DATE_WORDS, 'i').test(when)) {
    const found = new RegExp(`(?:${DAY_WORDS},?\\s+)?${DATE_WORDS}`, 'i').exec(en.join(' '));
    if (found) when = found[0] + (when ? `, ${when}` : '');
  }
  const sentences = (list) => brief(list.map((d) => (/[.!?…)"'”]$/.test(d) ? d : d + '.')).join(' '), 260);
  return {
    title_en: entry.title_en, title_ko: entry.title_ko, summary_en: sentences(en), summary_ko: sentences(ko),
    when, where: entry.where, cost: entry.cost.join(', '), deadline: entry.deadline, links: entry.links,
  };
}

// Returns the items of a post written in the format, or null when the post is free writing.
export function readFormat(post) {
  const lines = String(post.text || '').split('\n');
  const ENTRY = /^\s*(?:\*\*|__)?\s*\d{1,2}[.)]\s+(.+)$/;
  const numbered = lines.filter((l) => ENTRY.test(l));
  // A digest: "1. **Title**" entries, each with its lines beneath.
  if (numbered.length >= 2 || (numbered.length === 1 && /\*\*|__/.test(numbered[0]))) {
    const items = [];
    let entry = null, blank = false;
    for (const raw of lines) {
      if (!raw.trim()) { blank = true; continue; }
      const start = ENTRY.exec(raw);
      if (start) {
        if (entry) items.push(finishEntry(entry));
        const bold = /^(\*\*|__)(.+?)\1\s*[:：]?\s*(.*)$/.exec(start[1].trim());
        entry = newEntry(bold ? bold[2] : start[1]);
        if (bold && bold[3]) addLine(entry, bold[3]);
        blank = false;
        continue;
      }
      if (!entry) continue;                                   // the digest's own heading
      // After an empty line only bulleted lines still belong to the entry; other lines close the digest.
      if (blank && !/^\s*[-*•]\s+/.test(raw)) { items.push(finishEntry(entry)); entry = null; continue; }
      blank = false;
      addLine(entry, raw);
    }
    if (entry) items.push(finishEntry(entry));
    return items.filter((item) => item.title_en).length ? items.filter((item) => item.title_en) : null;
  }
  // One announcement: a title line, then labelled lines, a paragraph or just a link.
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return null;
  const head = lines[first].trim();
  const rest = lines.slice(first + 1).filter((l) => l.trim());
  const boldHead = /^(?:\S+\s+)?(\*\*|__)(.+?)\1/.exec(head);
  const plainHead = noEmoji(noMarks(head));
  const titleLike = boldHead || (plainHead.length <= 70 && !/https?:\/\//.test(head) && !/[.!?]$/.test(plainHead));
  if (!titleLike || !rest.length) return null;
  const entry = newEntry(boldHead ? boldHead[2] : head);
  for (const raw of rest) addLine(entry, raw);
  const item = finishEntry(entry);
  const useful = item.title_en && (item.when || item.where || item.cost || item.deadline || item.links.length || item.summary_en || item.summary_ko);
  return useful ? [item] : null;
}

const short = (value, max) => scrub(String(value == null ? '' : value)).replace(/\s+/g, ' ').trim().slice(0, max);

// Keeps only what can be trusted from the model's answer: plain strings of sensible length,
// and links whose address really is in the post.
export function cleanItems(items, post) {
  const known = new Set();
  for (const l of post.links || []) known.add(l.url);
  for (const m of String(post.text).matchAll(/https?:\/\/[^\s<>)\]]+/g)) known.add(m[0].replace(/[.,!?]+$/, ''));
  const out = [];
  for (const raw of Array.isArray(items) ? items.slice(0, 8) : []) {
    if (!raw || typeof raw !== 'object') continue;
    const item = {
      title_en: short(raw.title_en, 80).replace(/[!.]+$/, ''),
      title_ko: short(raw.title_ko, 80).replace(/[!.]+$/, ''),
      summary_en: short(raw.summary_en, 420),
      summary_ko: short(raw.summary_ko, 420),
      when: short(raw.when, 90), where: short(raw.where, 90), cost: short(raw.cost, 90), deadline: short(raw.deadline, 90),
      links: [],
    };
    if (!item.title_en) continue;
    if (!item.title_ko) item.title_ko = item.title_en;
    for (const l of Array.isArray(raw.links) ? raw.links : []) {
      const url = String((l && l.url) || '').trim().replace(/[.,!?]+$/, '');
      if (!known.has(url) || item.links.some((x) => x.url === url) || item.links.length >= 3) continue;
      item.links.push({ url, label_en: short(l.label_en, 40) || 'Open link', label_ko: short(l.label_ko, 40) || short(l.label_en, 40) || '링크 열기' });
    }
    out.push(item);
  }
  return out;
}

async function askModel(env, post) {
  const posted = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', dateStyle: 'full' }).format(new Date(post.at));
  const titles = (post.links || []).filter((l) => l.title).map((l) => `- ${l.url} is titled "${l.title}"`).join('\n');
  const expected = numberedEntries(post.text);
  const count = expected > 1 ? `The post has ${expected} numbered entries, so answer with ${expected} ITEM blocks.\n` : '';
  const user = `Posted on ${posted} (Toronto).\n${count}${titles ? 'Link titles:\n' + titles + '\n' : ''}\nPOST:\n${post.text}`;
  const messages = [{ role: 'system', content: AI_SYSTEM }, { role: 'user', content: user }];
  const problems = [];
  let raw = '';
  for (const model of AI_MODELS) {
    const name = model.split('/').pop();
    try {
      const text = aiText(await env.AI.run(model, { messages, max_tokens: 4000, temperature: 0.2 }));
      raw = raw || text;
      const items = readItems(text);
      if (!items) { problems.push(`${name}: answer could not be read`); continue; }
      const cleaned = cleanItems(items, post);
      // A digest must come back whole: a missing entry is worse than showing the post as written.
      if (expected > 1 && cleaned.length < expected) { problems.push(`${name}: read ${cleaned.length} of ${expected} entries`); continue; }
      return { model, items: cleaned };
    } catch (err) {
      problems.push(`${name}: ${String((err && err.message) || err).slice(0, 120)}`);
    }
  }
  const error = new Error(problems.join(' | ').slice(0, 400));
  error.raw = String(raw).slice(0, 1500);
  throw error;
}

// Reads a calendar day out of words such as "Dec 26, 6 PM" or "December 4 to 6". The year is taken
// from the post: the first such day that is not long before the post itself.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export function dayIn(text, postAt) {
  const found = [...String(text || '').matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:\s*(?:-|–|to)\s*(\d{1,2})(?![\d:]|\s*(?:am|pm)))?/gi)];
  if (!found.length) return '';
  const last = found[found.length - 1];
  const month = MONTHS.indexOf(last[1].toLowerCase());
  const day = Math.max(Number(last[2]), Number(last[3] || 0));
  if (day < 1 || day > 31) return '';
  const posted = new Date(postAt);
  let year = posted.getUTCFullYear();
  if (Date.UTC(year, month, day) < posted.getTime() - 60 * 24 * HOUR) year++;
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const torontoDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 24 * HOUR).toISOString().slice(0, 10);

// "Tomorrow", "tonight" and "this Saturday" are counted from the day the post was written (Toronto time).
export function relativeDay(text, postAt) {
  const s = String(text || ''), posted = torontoDay(Date.parse(postAt));
  if (/\btomorrow\b/i.test(s)) return addDays(posted, 1);
  if (/\b(today|tonight)\b/i.test(s)) return posted;
  const named = /\bthis\s+(sun|mon|tue|wed|thu|fri|sat)/i.exec(s);
  if (!named) return '';
  const want = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(named[1].toLowerCase());
  return addDays(posted, (want - new Date(`${posted}T12:00:00Z`).getUTCDay() + 7) % 7);
}

// The clock time of an event, as "18:00" (and its end, when a range such as "1-3 PM" is written).
// With several dates in one line, the time after the last date is the one that goes with it.
export function timeIn(text) {
  const s = String(text || '');
  const dates = [...s.matchAll(new RegExp(DATE_WORDS, 'gi'))];
  const to24 = (h, m, ap) => `${String((Number(h) % 12) + (/pm/i.test(ap) ? 12 : 0)).padStart(2, '0')}:${m || '00'}`;
  const pick = (part) => {
    const range = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(part);
    if (range) {
      const end = to24(range[4], range[5], range[6]);
      let start = to24(range[1], range[2], range[3] || range[6]);
      if (!range[3] && start > end) start = to24(range[1], range[2], /pm/i.test(range[6]) ? 'am' : 'pm');
      return { time: start, end };
    }
    const one = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(part);
    return one ? { time: to24(one[1], one[2], one[3]), end: '' } : null;
  };
  return (dates.length && pick(s.slice(dates[dates.length - 1].index))) || pick(s) || { time: '', end: '' };
}

// Adds what the app needs to place an item in time: its day and clock time, and "until", the day
// after which it is old news (the event's day, or else its deadline).
function withDays(item, post) {
  // Something that repeats ("every Saturday") has no single day.
  const repeating = /\b(every|each|weekly|daily|monthly)\b/i.test(item.when);
  const day = repeating ? '' : (dayIn(item.when, post.at) || relativeDay(item.when, post.at));
  const clock = day ? timeIn(item.when) : { time: '', end: '' };
  const due = dayIn(item.deadline, post.at);
  return { ...item, title_ko: keepNames(item.title_en, item.title_ko), day, time: clock.time, end: clock.end, due, until: day || due };
}

// Several posts often carry one announcement: each weekly digest lists the Christmas party again,
// and a short reminder follows. One version is shown, the fullest one (the newest when equal);
// the others are marked as repeats so the app can leave them out.
const titleKey = (title) => String(title).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
  .map((w) => w.replace(/ies$/, 'y').replace(/s$/, '')).filter((w) => w && !['the', 'a', 'an', 'for', 'of', 'and', 'to', 'with', 'our'].includes(w)).join(' ');
const PLAIN_WORDS = ['meeting', 'night', 'form', 'rsvp', 'team', 'crossroad', 'cr', 'week', 'weekly', 'sunday', 'service',
  'new', 'update', 'reminder', 'event', 'sign', 'up', 'signup', 'registration', 'announcement', 'church', 'group'];
const fullness = (item) => ['when', 'where', 'cost', 'deadline'].filter((k) => item[k]).length * 2 + item.links.length * 2 + (item.summary_en.length > 60 ? 1 : 0);
function sameTopic(a, b) {
  if (a.day && b.day && a.day !== b.day) return false;       // two different days are two events
  if (a.key && a.key === b.key) return true;
  if (a.urls.some((u) => b.urls.includes(u))) return true;
  if (a.linkTitles.some((x) => b.linkTitles.includes(x))) return true;
  return a.words.filter((w) => b.words.includes(w)).length >= 2;
}
export function markRepeats(posts) {
  const groups = [];
  for (const post of posts) {
    const titles = new Map((post.links || []).filter((l) => l.title).map((l) => [l.url, l.title.toLowerCase().trim()]));
    for (const item of post.items || []) {
      delete item.repeat;
      const key = titleKey(item.title_en);
      const view = {
        item, key, day: item.day || '', at: Date.parse(post.at),
        words: key.split(' ').filter((w) => w && !PLAIN_WORDS.includes(w)),
        urls: item.links.map((l) => l.url),
        linkTitles: item.links.map((l) => titles.get(l.url)).filter(Boolean),
        score: fullness(item),
      };
      const group = groups.find((g) => g.members.some((m) => sameTopic(m, view)));
      if (!group) { groups.push({ best: view, members: [view] }); continue; }
      group.members.push(view);
      if (view.score > group.best.score) { group.best.item.repeat = true; group.best = view; } else item.repeat = true;
    }
  }
  // An announcement without any date stays current for a few weeks after it was last posted. A weekly
  // digest that keeps listing it keeps it current; once it is no longer listed, it becomes old news.
  for (const group of groups) {
    if (!group.best.item.until) group.best.item.until = addDays(torontoDay(Math.max(...group.members.map((m) => m.at))), UNDATED_DAYS);
  }
}

// CR's own names stay as written. If the Korean title lost one ("OhMok" turned into something else),
// the English title is used for both.
const OWN_NAMES = ['OhMok', 'Q&S', 'Crossroads', 'BLVD', 'Pilgrim'];
function keepNames(titleEn, titleKo) {
  const lost = OWN_NAMES.some((name) => titleEn.includes(name) && !String(titleKo).includes(name));
  return lost || !titleKo ? titleEn : titleKo;
}

// Attaches the tidied items that are already saved, and lists the posts that still need the model.
// This part is quick. Asking the model is slow, so it happens at the very end of a run (askPending),
// after the feed has been saved: a new post shows up at once and its tidy version a minute or two later.
// Cloudflare gives a free daily allowance for its AI. When it runs out, tidying pauses and tries
// again every half hour (a refused try costs nothing), so it carries on by itself soon after the
// allowance comes back. Posts simply show as written meanwhile.
const AI_USED_UP = /4006|3036|daily free allocation|neurons/i;
const AI_PAUSE = 30 * 60 * 1000;

function attachTidied(posts, saved, report, now) {
  const next = {}, todo = [];
  let done = 0, failed = 0, byFormat = 0;
  const paused = Number(saved._pause) > now && Number(saved._pause) - now <= AI_PAUSE;
  if (paused) { next._pause = saved._pause; next._why = saved._why || ''; }
  for (const post of posts) {
    let entry = saved[post.id];
    if (!entry || entry.v !== AI_VERSION || entry.e !== (post.edited || '')) entry = { v: AI_VERSION, e: post.edited || '', tries: 0, items: null };
    // A try that failed only because the allowance had run out does not count against the post.
    if (!entry.items && entry.problem && AI_USED_UP.test(entry.problem)) { entry.tries = 0; delete entry.problem; delete entry.t; }
    if (entry.items) {
      post.items = entry.items.map((item) => withDays(item, post));
      done++;
      if (entry.model) report.model = entry.model;
    } else {
      // Until the model has answered (or when it cannot), a post written in the format is read as it is.
      const own = cleanItems(readFormat(post) || [], post);
      if (own.length) { post.items = own.map((item) => withDays(item, post)); byFormat++; }
      if (entry.tries < AI_TRIES || now - (entry.t || 0) > 24 * HOUR) todo.push(post); else failed++;
    }
    if (!entry.items && entry.problem && !report.problem) report.problem = entry.problem;
    next[post.id] = entry;
  }
  markRepeats(posts);
  report.tidied = done; report.waiting = todo.length;
  if (byFormat) report.readFromFormat = byFormat;
  if (failed) report.failed = failed;
  if (paused) {
    report.pausedUntil = new Date(saved._pause).toISOString();
    report.problem = 'The free daily AI allowance is used up. Tidying tries again every half hour and resumes by itself.';
    return { next, todo: [] };
  }
  return { next, todo };
}

// Sends a few waiting posts to the model. Each answer is saved straight away. A short-lived lock keeps
// two overlapping runs from asking about the same post.
async function askPending(env, work, now) {
  if (!env.AI || !work || !work.todo.length) return;
  if (await env.STORE.get('ai-lock')) return;
  await env.STORE.put('ai-lock', '1', { expirationTtl: 300 });
  try {
    for (const post of work.todo.slice(0, AI_PER_RUN)) {
      const entry = work.next[post.id];
      entry.tries++; entry.t = now;
      try {
        const answer = await askModel(env, post);
        entry.items = answer.items; entry.model = answer.model; delete entry.problem; delete entry.raw;
      } catch (err) {
        entry.problem = String((err && err.message) || err).slice(0, 400);
        entry.raw = err && err.raw ? err.raw : '';
        if (AI_USED_UP.test(entry.problem)) {
          work.next._pause = now + AI_PAUSE;
          work.next._why = entry.problem;
          entry.tries--; delete entry.problem; delete entry.raw; delete entry.t;
          await env.STORE.put('ai', JSON.stringify(work.next));
          break;
        }
      }
      await env.STORE.put('ai', JSON.stringify(work.next));
    }
  } finally {
    await env.STORE.delete('ai-lock');
  }
}

// Attachment links carry a signature that changes over time. Ignore it when asking "did anything change?".
function fingerprint(sections) {
  return JSON.stringify(sections, (key, value) => (key === 'url' && typeof value === 'string' ? value.split('?')[0] : value));
}

// ---------- push notifications ----------

const utf8 = (s) => new TextEncoder().encode(s);
function b64u(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// The key pair that proves to Apple and Google that a push comes from this server. It is made here
// on first use and kept in this server's own storage, so nobody ever has to copy or paste it.
async function vapidKeys(env, create) {
  let keys = await readJson(env, 'vapid', null);
  if (!keys && create) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    keys = {
      publicKey: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)),
      privateJwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
      createdAt: new Date().toISOString(),
    };
    await env.STORE.put('vapid', JSON.stringify(keys));
  }
  return keys;
}

// One signed pass per push service, good for twelve hours and reused for every phone on that service.
async function vapidPass(keys, audience, passes) {
  if (passes[audience]) return passes[audience];
  const { key_ops, ext, ...jwk } = keys.privateJwk;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(utf8(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP_URL })));
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(`${head}.${body}`));
  return (passes[audience] = `vapid t=${head}.${body}.${b64u(signature)}, k=${keys.publicKey}`);
}

// Sends one empty push. The phone's copy of the app wakes up and fetches /api/notices.
async function sendPush(keys, endpoint, passes) {
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { TTL: '86400', Urgency: 'normal', Authorization: await vapidPass(keys, new URL(endpoint).origin, passes) },
    });
    const detail = res.ok ? '' : (await res.text().catch(() => '')).slice(0, 200);
    return { ok: res.ok, status: res.status, detail };
  } catch (err) {
    return { ok: false, status: 0, detail: String((err && err.message) || err).slice(0, 200) };
  }
}

// Only real push services are accepted, so this server cannot be pointed at other addresses.
function pushEndpoint(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.href.length > 2000) return '';
    return PUSH_HOSTS.some((rule) => rule.test(url.hostname)) ? url.href : '';
  } catch { return ''; }
}
async function subKey(endpoint) {
  return 'sub:' + b64u(await crypto.subtle.digest('SHA-256', utf8(endpoint))).slice(0, 40);
}
const topicLetters = (topics) => topics.map((t) => t[0]).join('');

export function isQuiet(now) {
  const hour = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', hour: 'numeric', hourCycle: 'h23' }).format(new Date(now)));
  return hour >= QUIET_FROM || hour < QUIET_UNTIL;
}

const cut = (text, max) => { const s = String(text || '').replace(/\s+/g, ' ').trim(); return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s; };
// The first line of a post that has words, without Discord's formatting marks and web addresses.
function firstLine(text) {
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, '').replace(/[*_~`#>|]/g, '').replace(/\s+/g, ' ').trim();
    if (/[\p{L}\p{N}]/u.test(line)) return line;
  }
  return '';
}

// What a notification says, in both languages. The app shows the one that matches its language.
// Announcements posted close together are told as one: a single announcement by its title and
// summary, several as a list of their titles.
function newsNotice(posts) {
  const seen = new Set(), entries = [];
  for (const post of posts) {
    const items = post.items || [];
    // A reminder of something already announced still counts as news when it is all the post says.
    const fresh = items.filter((it) => !it.repeat);
    const use = fresh.length ? fresh : items.slice(0, 1);
    if (!use.length) {
      const line = cut(firstLine(post.text), 100).replace(/[.!?…]+$/, '');
      if (line && !seen.has(line)) { seen.add(line); entries.push({ en: line, ko: line, sEn: '', sKo: '' }); }
    }
    for (const it of use) {
      if (seen.has(it.title_en)) continue;
      seen.add(it.title_en);
      entries.push({ en: it.title_en, ko: it.title_ko || it.title_en, sEn: it.summary_en, sKo: it.summary_ko || it.summary_en });
    }
  }
  if (entries.length === 1) {
    const e = entries[0];
    return { en: { t: e.en, b: cut(e.sEn, 140) || 'Open the app to read it.' }, ko: { t: e.ko, b: cut(e.sKo, 140) || '앱에서 확인해 주세요.' } };
  }
  if (entries.length > 1) {
    return {
      en: { t: `${entries.length} new announcements`, b: cut(entries.map((e) => e.en).join(', '), 140) },
      ko: { t: `새 공지 ${entries.length}개`, b: cut(entries.map((e) => e.ko).join(', '), 140) },
    };
  }
  return { en: { t: 'New announcement', b: 'Open the app to read it.' }, ko: { t: '새 공지', b: '앱에서 확인해 주세요.' } };
}
function sundayWords(day) {
  const d = new Date(`${day}T12:00:00Z`);
  if (!day || isNaN(d)) return { en: 'This week\'s service is ready to watch.', ko: '이번 주 예배 영상이 올라왔습니다.' };
  const en = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', month: 'long', day: 'numeric' }).format(d);
  return { en: `The ${en} service is ready to watch.`, ko: `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 예배 영상이 올라왔습니다.` };
}
function noticeFor(topic, thing) {
  if (topic === 'praise') {
    const line = cut(firstLine(thing.text), 100);
    return { en: { t: 'This week\'s praise', b: line || 'The song list is up.' }, ko: { t: '이번 주 찬양', b: line || '찬양 목록이 올라왔습니다.' } };
  }
  if (topic === 'cell') {
    const line = cut(thing.title || firstLine(thing.text), 100);
    return { en: { t: 'Cell group guide', b: line || 'This week\'s guide is up.' }, ko: { t: '셀모임 자료', b: line || '이번 주 자료가 올라왔습니다.' } };
  }
  const words = sundayWords(thing.service);
  return { en: { t: 'Sunday service video', b: words.en }, ko: { t: '주일 예배 영상', b: words.ko } };
}

// The service videos come from the app's own repository, where an hourly job lists the channel's streams.
async function serviceVideos() {
  const res = await fetch(SERVICES_URL, { headers: { 'User-Agent': 'crossroads-api' } });
  if (!res.ok) throw new Error(`services list answered ${res.status}`);
  const data = await res.json();
  return (data.items || []).filter((v) => v.id && v.watched !== false).map((v) => ({ id: v.id, at: v.published, service: v.service }));
}

// Runs once a minute, after the posts were read:
//  1. notices what is new and writes a notice for it,
//  2. outside the quiet hours, releases the waiting notices,
//  3. a little later, nudges the phones that asked for those topics, a few each minute.
export async function pushStep(env, sections, now, health) {
  const state = (await readJson(env, 'push', null)) || { seen: {}, notices: [], batch: null, last: null };
  const before = JSON.stringify(state);
  await vapidKeys(env, true);
  const stamp = new Date(now).toISOString();

  // The app looks after itself: when the Discord channels cannot be read for half an hour, phones
  // that turned on "App problems" are told once, and told again when it works again.
  const watch = state.watch || (state.watch = { badSince: 0, told: false });
  if (health && !health.ok) {
    if (!watch.badSince) watch.badSince = now;
    if (!watch.told && now - watch.badSince >= ALERT_AFTER) {
      watch.told = true;
      const why = cut(health.reason || 'unknown problem', 120);
      state.notices.unshift({
        id: `admin:${watch.badSince}`, topic: 'admin', at: stamp, released: null, url: '#install',
        en: { t: 'CR app: Discord is not being read', b: why }, ko: { t: 'CR 앱: Discord를 읽지 못하고 있습니다', b: why },
      });
    }
  } else if (health) {
    if (watch.told) {
      state.notices.unshift({
        id: `admin:${watch.badSince}:ok`, topic: 'admin', at: stamp, released: null, url: '#home',
        en: { t: 'CR app: working again', b: 'Discord is being read again.' }, ko: { t: 'CR 앱: 다시 정상입니다', b: 'Discord를 다시 읽고 있습니다.' },
      });
    }
    watch.badSince = 0; watch.told = false;
  }

  // Without the channels (they could not be read this minute) nothing new can be noticed,
  // but waiting notices still go out.
  const lists = sections ? { news: sections.announcements, praise: sections.praise, cell: sections.cell } : {};
  // The video list is looked at every ten minutes (and on the very first run).
  if (!state.seen.sunday || new Date(now).getUTCMinutes() % 10 === 4) {
    try { lists.sunday = await serviceVideos(); delete state.problem; } catch (err) { state.problem = err.message; }
  }
  for (const topic of PUSH_TOPICS) {
    const list = lists[topic];
    if (!Array.isArray(list)) continue;
    // The first time a topic is seen, everything already there counts as known: no flood of old news.
    if (!state.seen[topic]) { state.seen[topic] = list.map((x) => x.id).slice(0, 300); continue; }
    const known = new Set(state.seen[topic]);
    if (topic === 'news') {
      // Announcements wait until no new one has arrived for a while, then go out as one notification.
      const unseen = list.filter((post) => !known.has(post.id));
      const recent = unseen.filter((post) => now - Date.parse(post.at) < NOTICE_FRESH);   // old posts that merely resurfaced are not announced
      const times = recent.map((post) => Date.parse(post.at));
      if (recent.length && now - Math.max(...times) < NEWS_BUNDLE && now - Math.min(...times) < NEWS_BUNDLE_MAX) continue;
      if (unseen.length) state.seen.news = [...unseen.map((post) => post.id), ...state.seen.news].slice(0, 300);
      if (recent.length) state.notices.unshift({ id: `news:${recent[0].id}`, topic, at: stamp, released: null, url: '#news', ...newsNotice(recent) });
      continue;
    }
    const fresh = [];
    for (const thing of list) {
      if (known.has(thing.id)) continue;
      fresh.push(thing.id);
      if (!(now - Date.parse(thing.at) < NOTICE_FRESH)) continue;      // old things that merely resurfaced are not announced
      state.notices.unshift({ id: `${topic}:${thing.id}`, topic, at: stamp, released: null, url: `#${topic}`, ...noticeFor(topic, thing) });
    }
    if (fresh.length) state.seen[topic] = [...fresh, ...state.seen[topic]].slice(0, 300);
  }
  // A one-off test notification for every phone that has Announcements on. It goes out once each time
  // the TEST_PUSH value in wrangler.jsonc changes, and it does not wait for the morning.
  const test = String(env.TEST_PUSH || '').trim();
  if (test && !(state.seen.test || []).includes(test)) {
    state.seen.test = [test, ...(state.seen.test || [])].slice(0, 20);
    state.notices.unshift({
      id: `test:${test}`, topic: 'news', urgent: true, at: new Date(now).toISOString(), released: null, url: '#install',
      en: { t: 'Test notification', b: 'Sent from the Crossroads server. Notifications are working.' },
      ko: { t: '테스트 알림', b: 'Crossroads 서버에서 보낸 테스트입니다. 알림이 잘 작동합니다.' },
    });
  }
  state.notices = state.notices.filter((n) => now - Date.parse(n.at) < NOTICE_KEEP).slice(0, 20);

  if (!state.batch) {
    const quiet = isQuiet(now);
    const waiting = state.notices.filter((n) => !n.released && (n.urgent || !quiet));
    if (waiting.length) {
      for (const n of waiting) n.released = new Date(now).toISOString();
      state.batch = { topics: [...new Set(waiting.map((n) => n.topic))], at: now, cursor: '', sent: 0, gone: 0, failed: 0 };
    }
  } else if (now - state.batch.at >= SETTLE) {
    const batch = state.batch;
    const keys = await vapidKeys(env, false);
    const listed = await env.STORE.list({ prefix: 'sub:', limit: 1000 });
    const passes = {};
    let tried = 0, finished = true;
    for (const entry of listed.keys) {
      if (entry.name <= batch.cursor) continue;
      if (tried >= PUSH_PER_RUN) { finished = false; break; }
      batch.cursor = entry.name;
      const meta = entry.metadata || {};
      if (!batch.topics.some((topic) => String(meta.t || '').includes(topic[0]))) continue;
      let endpoint = meta.e;
      if (!endpoint) { const whole = await readJson(env, entry.name, null); endpoint = whole && whole.endpoint; }
      if (!endpoint) continue;
      tried++;
      const result = await sendPush(keys, endpoint, passes);
      if (result.ok) batch.sent++;
      else if (result.status === 404 || result.status === 410) { batch.gone++; await env.STORE.delete(entry.name); }   // the phone unsubscribed
      else { batch.failed++; batch.problem = `${result.status} ${result.detail}`.trim(); }
    }
    if (finished) {
      state.last = { at: new Date(now).toISOString(), topics: batch.topics, sent: batch.sent, gone: batch.gone, failed: batch.failed, ...(batch.problem ? { problem: batch.problem } : {}) };
      state.batch = null;
    }
  }
  if (JSON.stringify(state) !== before) await env.STORE.put('push', JSON.stringify(state));
  return state;
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 6000) return null;
  try { const body = JSON.parse(text); return body && typeof body === 'object' ? body : null; } catch { return null; }
}

// Requests from the app about notifications.
async function pushRequest(request, env, url, origin) {
  if (url.pathname === '/api/notices') {
    const state = (await readJson(env, 'push', null)) || { notices: [] };
    const notices = (state.notices || []).filter((n) => n.released).map(({ id, topic, released, url: link, en, ko }) => ({ id, topic, at: released, url: link, en, ko }));
    return json({ notices }, 200, origin);
  }
  if (url.pathname === '/api/push/key') {
    const keys = await vapidKeys(env, false);
    return keys ? json({ key: keys.publicKey }, 200, origin) : json({ ok: false, error: 'Notifications are not ready yet' }, 503, origin);
  }
  if (request.method !== 'POST') return json({ ok: false, error: 'Use POST' }, 405, origin);
  // Changes are accepted from the app's own pages only.
  if (!origin) return json({ ok: false, error: 'Not allowed from this site' }, 403, origin);
  const body = await readBody(request);
  const endpoint = pushEndpoint(body && body.endpoint);
  if (!endpoint) return json({ ok: false, error: 'Not a push address' }, 400, origin);
  const key = await subKey(endpoint);

  if (url.pathname === '/api/push/subscribe') {
    const topics = PUSH_TOPICS.filter((t) => Array.isArray(body.topics) && body.topics.includes(t));
    const lang = body.lang === 'ko' ? 'ko' : 'en';
    const now = Date.now();
    const had = await readJson(env, key, null);
    // Nothing is rewritten when nothing changed in the last week.
    if (!had || had.lang !== lang || topicLetters(had.topics || []) !== topicLetters(topics) || now - Date.parse(had.at) > 7 * 24 * HOUR) {
      const meta = { t: topicLetters(topics) };
      if (endpoint.length <= 800) meta.e = endpoint;
      await env.STORE.put(key, JSON.stringify({ endpoint, topics, lang, at: new Date(now).toISOString(), since: (had && had.since) || new Date(now).toISOString() }), { metadata: meta });
    }
    return json({ ok: true, topics }, 200, origin);
  }
  if (url.pathname === '/api/push/unsubscribe') {
    await env.STORE.delete(key);
    return json({ ok: true }, 200, origin);
  }
  if (url.pathname === '/api/push/test') {
    if (!(await readJson(env, key, null))) return json({ ok: false, error: 'This phone is not subscribed yet' }, 404, origin);
    const keys = await vapidKeys(env, false);
    if (!keys) return json({ ok: false, error: 'Notifications are not ready yet' }, 503, origin);
    const result = await sendPush(keys, endpoint, {});
    return json({ ok: result.ok, status: result.status, detail: result.detail }, 200, origin);
  }
  return json({ ok: false, error: 'Not found' }, 404, origin);
}

// ---------- calendar files ("Add to calendar") ----------

const icsText = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');
// Calendar files want lines of at most 75 bytes; longer ones continue on the next line after a space.
function icsFold(line) {
  const enc = new TextEncoder(), out = [];
  let cur = '', size = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (size + n > 73) { out.push(cur); cur = ' '; size = 1; }
    cur += ch; size += n;
  }
  out.push(cur);
  return out.join('\r\n');
}
const TORONTO_ZONE = [
  'BEGIN:VTIMEZONE', 'TZID:America/Toronto',
  'BEGIN:STANDARD', 'DTSTART:19701101T020000', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'TZNAME:EST', 'END:STANDARD',
  'BEGIN:DAYLIGHT', 'DTSTART:19700308T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'TZNAME:EDT', 'END:DAYLIGHT',
  'END:VTIMEZONE',
];
// One event as a calendar file. With a clock time it lasts until "end" (two hours when none is given);
// without one it is an all-day event.
export function icsEvent({ uid, day, time, end, title, where, notes, weekly }, now) {
  const compact = (d) => d.replace(/-/g, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Crossroads//CR app//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', ...TORONTO_ZONE,
    'BEGIN:VEVENT', `UID:${uid}@crossroads`, `DTSTAMP:${new Date(now).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`];
  if (time) {
    const start = Date.parse(`${day}T${time}:00Z`);
    let stop = end ? Date.parse(`${day}T${end}:00Z`) : start + 2 * HOUR;
    if (stop <= start) stop += 24 * HOUR;
    const local = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15);
    lines.push(`DTSTART;TZID=America/Toronto:${local(start)}`, `DTEND;TZID=America/Toronto:${local(stop)}`);
  } else {
    lines.push(`DTSTART;VALUE=DATE:${compact(day)}`, `DTEND;VALUE=DATE:${compact(addDays(day, 1))}`);
  }
  if (weekly) lines.push('RRULE:FREQ=WEEKLY');
  lines.push(`SUMMARY:${icsText(title)}`);
  if (where) lines.push(`LOCATION:${icsText(where)}`);
  if (notes) lines.push(`DESCRIPTION:${icsText(notes)}`);
  lines.push(`URL:${APP_URL}`, 'END:VEVENT', 'END:VCALENDAR');
  return lines.map(icsFold).join('\r\n') + '\r\n';
}
async function calendarRequest(env, url) {
  const now = Date.now();
  let event = null;
  if (url.searchParams.get('sunday')) {
    const today = torontoDay(now);
    const sunday = addDays(today, (7 - new Date(`${today}T12:00:00Z`).getUTCDay()) % 7);
    event = { uid: 'sunday-service', day: sunday, time: '13:00', end: '14:30', weekly: true, title: 'Crossroads Sunday Service', where: 'Library (2nd floor), 21 Mullen Dr, Vaughan, ON L4J 2T6', notes: 'Crossroads (CR), Pilgrim Community Church. Every Sunday at 1:00 PM.' };
  } else {
    const feed = await readJson(env, 'feed', { sections: {} });
    const post = ((feed.sections || {}).announcements || []).find((x) => x.id === url.searchParams.get('p'));
    const item = post && (post.items || [])[Number(url.searchParams.get('i')) || 0];
    if (item && item.day) {
      const notes = [item.summary_en, item.cost ? `Cost: ${item.cost}` : '', item.deadline ? `Deadline: ${item.deadline}` : '', ...item.links.map((l) => `${l.label_en}: ${l.url}`)].filter(Boolean).join('\n');
      event = { uid: `${post.id}-${Number(url.searchParams.get('i')) || 0}`, day: item.day, time: item.time, end: item.end, title: item.title_en, where: item.where, notes };
    }
  }
  if (!event) return new Response('No such event', { status: 404 });
  return new Response(icsEvent(event, now), { status: 200, headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': 'inline; filename="crossroads.ics"', 'Cache-Control': 'no-store' } });
}

// ---------- how much the app is used ----------
//
// Counts only. Nothing identifies a person or a phone: the app itself says "this is my first visit
// today" or "this week", and that is how devices are counted without any id. Each running copy of
// this server keeps its own tally and saves it now and then under its own name; the totals are the
// sum of those tallies.
const VIEWS = ['home', 'sunday', 'praise', 'cell', 'more', 'news', 'about', 'discord', 'new-here', 'calendar', 'meet', 'serve', 'install', 'usage'];
const tally = { id: '', day: '', n: {}, dirty: false, pending: false, writes: 0 };
function countVisit(body, now) {
  const day = torontoDay(now);
  if (!tally.id) tally.id = b64u(crypto.getRandomValues(new Uint8Array(6)));
  if (tally.day !== day) { tally.day = day; tally.n = {}; tally.writes = 0; }
  const add = (k) => { tally.n[k] = (tally.n[k] || 0) + 1; };
  add('o');                                  // visits
  if (body.d) add('d');                      // devices today
  if (body.w) add('w');                      // devices this week
  if (body.i) add('i');                      // visits from the installed app
  if (body.n) add('n');                      // visits from a device with notifications on
  if (body.l === 'ko') add('k');             // visits in Korean
  for (const v of new Set(Array.isArray(body.v) ? body.v.slice(0, 20) : [])) if (VIEWS.includes(v)) add(`v_${v}`);
  tally.dirty = true;
}
async function saveTally(env) {
  if (!tally.dirty || tally.writes >= 60) return;
  tally.dirty = false; tally.writes++;
  await env.STORE.put(`stat:${tally.day}:${tally.id}`, '1', { metadata: { ...tally.n }, expirationTtl: 70 * 24 * 3600 });
}
let statsCache = null;
async function readStats(env, now) {
  if (statsCache && now - statsCache.at < 5 * 60 * 1000) return statsCache.body;
  const byDay = {};
  let cursor;
  for (let page = 0; page < 3; page++) {
    const listed = await env.STORE.list({ prefix: 'stat:', limit: 1000, cursor });
    for (const entry of listed.keys) {
      const into = byDay[entry.name.split(':')[1]] || (byDay[entry.name.split(':')[1]] = {});
      for (const [k, v] of Object.entries(entry.metadata || {})) into[k] = (into[k] || 0) + (Number(v) || 0);
    }
    if (listed.list_complete || !listed.cursor) break;
    cursor = listed.cursor;
  }
  const today = torontoDay(now);
  const days = [], weeks = {};
  for (let back = 0; back < 35; back++) {
    const day = addDays(today, -back), n = byDay[day] || {};
    const views = {};
    for (const v of VIEWS) if (n[`v_${v}`]) views[v] = n[`v_${v}`];
    days.push({ day, visits: n.o || 0, devices: n.d || 0, installed: n.i || 0, notifying: n.n || 0, korean: n.k || 0, views });
    const from = addDays(day, -new Date(`${day}T12:00:00Z`).getUTCDay());      // weeks run Sunday to Saturday
    const week = weeks[from] || (weeks[from] = { from, devices: 0, visits: 0, views: {} });
    week.devices += n.w || 0; week.visits += n.o || 0;
    for (const [v, c] of Object.entries(views)) week.views[v] = (week.views[v] || 0) + c;
  }
  const phones = { total: 0, news: 0, sunday: 0, praise: 0, cell: 0, admin: 0 };
  for (const entry of (await env.STORE.list({ prefix: 'sub:', limit: 1000 })).keys) {
    phones.total++;
    for (const topic of PUSH_TOPICS) if (String((entry.metadata || {}).t || '').includes(topic[0])) phones[topic]++;
  }
  const body = { asOf: new Date(now).toISOString(), today, days: days.slice(0, 14), weeks: Object.values(weeks).slice(0, 5), notifications: phones };
  statsCache = { at: now, body };
  return body;
}

// ---------- the every-minute job ----------

export async function sync(env) {
  const status = { ok: false, discord: 'not connected', sections: {} };
  const now = Date.now();
  let aiWork = null, readSections = null;
  try {
    if (!botToken(env)) throw new Error('DISCORD_TOKEN has not been added yet');
    const wanted = wantedChannels(env);
    if (!wanted.length) {
      // No channels chosen yet: still prove that the token works.
      const me = await discord(env, '/users/@me');
      status.discord = `connected as ${me.username}`;
      throw new Error('No channels chosen yet');
    }
    const channels = await resolveChannels(env, wanted);
    status.discord = 'connected';
    const old = await readJson(env, 'feed', { sections: {} });
    // Everything is re-read every six hours so that file links stay fresh.
    const stale = !old.savedAt || now - Date.parse(old.savedAt) > 6 * HOUR;
    const sections = {};
    let failed = false;
    for (const [section] of wanted) {
      const channel = channels[section];
      if (!channel || channel.missing) {
        const close = channel && channel.close && channel.close.length ? `. Close names: ${channel.close.join(', ')}` : '';
        status.sections[section] = { error: `No channel named "${channel ? channel.missing : section}" in the server${close}` };
        sections[section] = (old.sections || {})[section] || [];
        failed = true;
        continue;
      }
      try {
        const earlier = new Map(((old.sections || {})[section] || []).map((post) => [post.id, post]));
        const forum = FORUM_TYPES.includes(channel.type);
        let posts = [];
        if (forum) {
          posts = await readForum(env, channel, earlier, stale, FORUM_TITLE_RULES[section]);
        } else {
          let messages = await discord(env, `/channels/${channel.id}/messages?limit=${POSTS_PER_CHANNEL}`);
          // 0 is a normal message and 19 is a reply. Joins, pins and other system notes are skipped.
          messages = messages.filter((m) => m.type === 0 || m.type === 19);
          if (JOINED_SECTIONS.includes(section)) messages = joinRuns(messages);
          for (const m of messages) posts.push(await inlineTextFiles(toPost(m, channel), earlier.get(m.id)));
        }
        // A post with nothing left to show (for example, one that only tagged someone) is dropped.
        posts = posts.filter((post) => post.title || post.text || post.files.length || post.links.length);
        status.sections[section] = { channel: channel.name, kind: forum ? 'forum' : 'chat', posts: posts.length };
        if (AI_SECTIONS.includes(section)) {
          const cutoff = now - NEWS_DAYS * 24 * HOUR;
          posts = posts.filter((post, i) => i < NEWS_MINIMUM || Date.parse(post.at) >= cutoff);
          status.sections[section].posts = posts.length;
          status.sections[section].ai = {};
          aiWork = attachTidied(posts, await readJson(env, 'ai', {}), status.sections[section].ai, now);
          if (!env.AI) status.sections[section].ai.problem = 'AI is not switched on for this server';
        }
        sections[section] = posts;
      } catch (err) {
        status.sections[section] = { channel: channel.name, error: err.message };
        sections[section] = (old.sections || {})[section] || [];
        failed = true;
      }
    }
    // Save when something changed, or on the six-hour refresh.
    if (stale || fingerprint(sections) !== fingerprint(old.sections || {})) {
      await env.STORE.put('feed', JSON.stringify({ savedAt: new Date(now).toISOString(), sections }));
    }
    status.ok = !failed;
    readSections = sections;
  } catch (err) {
    status.error = err.message;
  }
  // Notifications never get in the way of the feed: a problem here is only noted. This step also runs
  // when Discord could not be read, because that is exactly when leaders need to be told.
  const health = { ok: status.ok && !status.error, reason: status.error || Object.values(status.sections).map((s) => s.error).filter(Boolean)[0] || '' };
  try { await pushStep(env, readSections, now, health); } catch (err) { status.push = `problem: ${String((err && err.message) || err).slice(0, 160)}`; }
  // The status is saved only when it changes; a separate heartbeat is saved every fifteen minutes.
  const before = await readJson(env, 'status', null);
  if (JSON.stringify(before && before.status) !== JSON.stringify(status)) {
    await env.STORE.put('status', JSON.stringify({ changedAt: new Date(now).toISOString(), status }));
  }
  const beat = await env.STORE.get('heartbeat');
  if (!beat || now - Date.parse(beat) > 15 * 60 * 1000) await env.STORE.put('heartbeat', new Date(now).toISOString());
  // Last of all, the slow part: a few announcements are sent to the model for tidying.
  try { await askPending(env, aiWork, now); } catch { /* tried again next minute */ }
  return status;
}

// ---------- requests from the app ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const asked = request.headers.get('Origin');
    const origin = allowed.includes(asked) ? asked : null;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });

    if (url.pathname === '/' || url.pathname === '/api/health' || url.pathname === '/api/status') {
      const saved = await readJson(env, 'status', null);
      const push = await readJson(env, 'push', null);
      // How many phones have notifications on, and for what. No addresses.
      const phones = { total: 0, news: 0, sunday: 0, praise: 0, cell: 0, admin: 0 };
      try {
        for (const entry of (await env.STORE.list({ prefix: 'sub:', limit: 1000 })).keys) {
          phones.total++;
          for (const topic of PUSH_TOPICS) if (String((entry.metadata || {}).t || '').includes(topic[0])) phones[topic]++;
        }
      } catch { /* the count is only for information */ }
      return json({
        ok: true,
        service: 'crossroads-api',
        stage: 'Discord reader',
        build: BUILD,
        tokenAdded: Boolean(botToken(env)),
        tokenFoundAs: tokenName(env),
        settingNames: Object.keys(env).filter((k) => typeof env[k] === 'string'),
        channelsChosen: Object.fromEntries(wantedChannels(env)),
        lastCheck: await env.STORE.get('heartbeat'),
        lastChange: saved ? saved.changedAt : null,
        discord: saved ? saved.status : null,
        push: push ? {
          phones,
          quietNow: isQuiet(Date.now()),
          waiting: (push.notices || []).filter((n) => !n.released).length,
          sending: push.batch ? { topics: push.batch.topics, sent: push.batch.sent } : null,
          last: push.last || null,
          watch: push.watch && push.watch.badSince ? { failingSince: new Date(push.watch.badSince).toISOString(), leadersTold: push.watch.told } : null,
          recent: (push.notices || []).slice(0, 5).map((n) => ({ topic: n.topic, at: n.at, released: n.released, title: n.en.t })),
          ...(push.problem ? { problem: push.problem } : {}),
        } : null,
      }, 200, origin);
    }
    if (url.pathname === '/api/notices' || url.pathname.startsWith('/api/push/')) return pushRequest(request, env, url, origin);
    if (url.pathname === '/api/event.ics') return calendarRequest(env, url);
    if (url.pathname === '/api/hit') {
      // One small note per visit, sent by the app as it is put away. Accepted from the app's own pages only.
      if (request.method !== 'POST' || !origin) return json({ ok: false }, 403, origin);
      const body = await readBody(request);
      if (body) {
        countVisit(body, Date.now());
        // Saved a little later, so that a burst of visits becomes one write.
        if (ctx && !tally.pending) {
          tally.pending = true;
          ctx.waitUntil(new Promise((done) => setTimeout(done, 15000)).then(() => { tally.pending = false; return saveTally(env); }).catch(() => { tally.pending = false; }));
        } else if (!ctx) await saveTally(env);
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (url.pathname === '/api/stats') return json(await readStats(env, Date.now()), 200, origin);
    if (url.pathname === '/api/ai-notes') {
      const saved = await readJson(env, 'ai', {});
      const entries = Object.entries(saved).filter(([id]) => !id.startsWith('_'));
      const notes = entries.filter(([, e]) => !e.items).map(([id, e]) => ({ id, tries: e.tries, problem: e.problem || '', answer: e.raw || '' }));
      return json({ version: AI_VERSION, pausedUntil: saved._pause ? new Date(saved._pause).toISOString() : null, pausedBecause: saved._why || '', tidied: entries.filter(([, e]) => e.items).length, notTidied: notes }, 200, origin);
    }
    if (url.pathname === '/api/feed') {
      const feed = await env.STORE.get('feed');
      return json(feed || { savedAt: null, sections: {} }, 200, origin);
    }
    return json({ ok: false, error: 'Not found' }, 404, origin);
  },

  // Awaited rather than handed to waitUntil: asking the AI model can take longer than the
  // half minute that background work is given after a handler returns.
  async scheduled(controller, env, ctx) {
    await sync(env);
  },
};
