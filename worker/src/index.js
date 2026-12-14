// Crossroads API.
// Step 1 of the Cloudflare setup: a server the app can reach.
// Discord, AI clean-up of announcements and push notifications are added here in later steps.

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
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const asked = request.headers.get('Origin');
    const origin = allowed.includes(asked) ? asked : null;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });

    if (url.pathname === '/' || url.pathname === '/api/health') {
      return json({ ok: true, service: 'crossroads-api', stage: 'connected, no Discord yet' }, 200, origin);
    }
    if (url.pathname === '/api/feed') {
      // Filled from Discord in a later step.
      return json({ announcements: [], praise: [], cell: [] }, 200, origin);
    }
    return json({ ok: false, error: 'Not found' }, 404, origin);
  },
};
