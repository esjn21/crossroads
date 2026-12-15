// Crossroads API: the small server behind the app.
//
// Every minute it reads the Discord channels named in wrangler.jsonc and keeps a copy of their
// recent posts. The app reads that copy from /api/feed. /api/status says what is connected.
// The bot token never leaves Cloudflare: it is a secret named DISCORD_TOKEN, set in the dashboard.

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

// Discord writes mentions and custom emoji as codes. Members' names never leave Discord:
// mentions of people, roles and @everyone are removed, and other codes are made readable.
export function tidyText(message) {
  return String(message.content || '')
    .replace(/<@[!&]?\d+>/g, '')
    .replace(/@(everyone|here)\b/g, '')
    .replace(/<#\d+>/g, '#channel')
    .replace(/<a?:(\w+):\d+>/g, ':$1:')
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

// Attachment links carry a signature that changes over time. Ignore it when asking "did anything change?".
function fingerprint(sections) {
  return JSON.stringify(sections, (key, value) => (key === 'url' && typeof value === 'string' ? value.split('?')[0] : value));
}

// ---------- the every-minute job ----------

export async function sync(env) {
  const status = { ok: false, discord: 'not connected', sections: {} };
  const now = Date.now();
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
        sections[section] = posts.filter((post) => post.title || post.text || post.files.length || post.links.length);
        status.sections[section] = { channel: channel.name, kind: forum ? 'forum' : 'chat', posts: sections[section].length };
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
  } catch (err) {
    status.error = err.message;
  }
  // The status is saved only when it changes; a separate heartbeat is saved every fifteen minutes.
  const before = await readJson(env, 'status', null);
  if (JSON.stringify(before && before.status) !== JSON.stringify(status)) {
    await env.STORE.put('status', JSON.stringify({ changedAt: new Date(now).toISOString(), status }));
  }
  const beat = await env.STORE.get('heartbeat');
  if (!beat || now - Date.parse(beat) > 15 * 60 * 1000) await env.STORE.put('heartbeat', new Date(now).toISOString());
  return status;
}

// ---------- requests from the app ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const asked = request.headers.get('Origin');
    const origin = allowed.includes(asked) ? asked : null;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });

    if (url.pathname === '/' || url.pathname === '/api/health' || url.pathname === '/api/status') {
      const saved = await readJson(env, 'status', null);
      return json({
        ok: true,
        service: 'crossroads-api',
        stage: 'Discord reader',
        tokenAdded: Boolean(botToken(env)),
        tokenFoundAs: tokenName(env),
        settingNames: Object.keys(env).filter((k) => typeof env[k] === 'string'),
        channelsChosen: Object.fromEntries(wantedChannels(env)),
        lastCheck: await env.STORE.get('heartbeat'),
        lastChange: saved ? saved.changedAt : null,
        discord: saved ? saved.status : null,
      }, 200, origin);
    }
    if (url.pathname === '/api/feed') {
      const feed = await env.STORE.get('feed');
      return json(feed || { savedAt: null, sections: {} }, 200, origin);
    }
    return json({ ok: false, error: 'Not found' }, 404, origin);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(sync(env));
  },
};
