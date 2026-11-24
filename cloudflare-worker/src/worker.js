/**
 * Athkar Daily Reminder — Cloudflare Worker
 *
 * Secrets (set via `wrangler secret put`):
 *   WHATSAPP_TOKEN        — Meta permanent system user token
 *   WHATSAPP_PHONE_ID     — Meta Phone Number ID
 *   WEBHOOK_VERIFY_TOKEN  — Any random string for Meta webhook verification
 *   ALLOWED_ORIGIN        — https://staging.athkarr.com  OR  https://athkarr.com
 *   APP_SECRET            — Meta App Secret; used to verify X-Hub-Signature-256 on webhook POSTs
 *
 * KV Binding:
 *   SUBSCRIBERS           — namespace bound in wrangler.toml
 *   Key:   "sub:+966501234567"
 *   Value: JSON { phone, subscribedAt, active }
 */

const WA_API = 'https://graph.facebook.com/v21.0';

const MORNING_TEMPLATE = 'adhkar_sabah';
const EVENING_TEMPLATE = 'adhkar_masa';

const MORNING_URL = 'https://athkarr.com/sabah-masa/';
const EVENING_URL = 'https://athkarr.com/sabah-masa/';

// ── CORS headers ──────────────────────────────────────────────────────────────
function corsHeaders(origin, allowed) {
  if (!origin || origin !== allowed) {
    return {};
  }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

// ── JSON response helper ──────────────────────────────────────────────────────
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

// ── Security helpers ──────────────────────────────────────────────────────────
const MAX_BODY_BYTES = 2048;
const PHONE_RE = /^\+[1-9]\d{6,14}$/;

// Constant-time string comparison
function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// Read a small JSON body; returns null if too large or invalid
async function readJson(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Verify Meta's X-Hub-Signature-256 header (HMAC-SHA256 of raw body)
async function verifyMetaSignature(rawBody, header, secret) {
  if (!header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  const hex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  return safeEqual(hex, header.slice(7));
}

// ── Send a WhatsApp template message ─────────────────────────────────────────
async function sendTemplate(env, to, templateName, urlParam) {
  const body = {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: 'ar' },
      components: [
        {
          type: 'body',
          parameters: [{ type: 'text', text: urlParam }],
        },
      ],
    },
  };

  const resp = await fetch(`${WA_API}/${env.WHATSAPP_PHONE_ID}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const err = await resp.text();
    console.error(`WhatsApp send failed for ${to}: ${err}`);
  }
  return resp.ok;
}

// ── Fetch all active subscriber phone numbers from KV ─────────────────────────
async function getActiveSubscribers(env) {
  const phones = [];
  let cursor = undefined;

  do {
    const result = await env.SUBSCRIBERS.list({
      prefix: 'sub:',
      ...(cursor ? { cursor } : {}),
    });

    for (const key of result.keys) {
      const val = await env.SUBSCRIBERS.get(key.name);
      if (val) {
        try {
          const rec = JSON.parse(val);
          if (rec.active) phones.push(rec.phone);
        } catch (_) {}
      }
    }

    cursor = result.list_complete ? undefined : result.cursor;
  } while (cursor);

  return phones;
}

// ── Scheduled handler (cron) ─────────────────────────────────────────────────
async function handleScheduled(event, env) {
  // 04:00 UTC → 07:00 Riyadh (morning)   cron "0 4 * * *"
  // 13:00 UTC → 16:00 Riyadh (evening)   cron "0 13 * * *"
  // Decide from the cron expression that fired, not the wall clock (delays can shift the hour)
  const isMorning = event && event.cron
    ? event.cron === '0 4 * * *'
    : new Date().getUTCHours() < 9;
  const template = isMorning ? MORNING_TEMPLATE : EVENING_TEMPLATE;
  const url = isMorning ? MORNING_URL : EVENING_URL;

  console.log(`[cron] ${isMorning ? 'Morning' : 'Evening'} send — ${new Date().toISOString()}`);

  const subscribers = await getActiveSubscribers(env);
  console.log(`[cron] Sending to ${subscribers.length} subscribers`);

  for (const phone of subscribers) {
    await sendTemplate(env, phone, template, url);
    // 100ms gap — avoids bursting Meta's rate limit
    await new Promise(r => setTimeout(r, 100));
  }
}

// ── HTTP handler ──────────────────────────────────────────────────────────────
async function handleRequest(request, env) {
  const url    = new URL(request.url);
  const origin = request.headers.get('Origin') || '';
  const cors   = corsHeaders(origin, env.ALLOWED_ORIGIN);

  // Preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }

  // ── POST /api/subscribe ────────────────────────────────────────────────────
  if (url.pathname === '/api/subscribe' && request.method === 'POST') {
    // Browser requests must come from the site itself
    if (!env.ALLOWED_ORIGIN || origin !== env.ALLOWED_ORIGIN) {
      return json({ error: 'forbidden' }, 403);
    }
    const body = await readJson(request);
    if (!body || typeof body !== 'object') return json({ error: 'invalid JSON' }, 400, cors);

    const phone   = typeof body.phone === 'string' ? body.phone.trim() : '';
    const consent = body.consent === true;

    // E.164 validation: + followed by 7–15 digits (no leading zero)
    if (!PHONE_RE.test(phone) || !consent) {
      return json({ error: 'رقم غير صحيح أو الموافقة مفقودة' }, 400, cors);
    }

    const key      = `sub:${phone}`;
    const existing = await env.SUBSCRIBERS.get(key);
    if (existing) {
      try {
        if (JSON.parse(existing).active) {
          return json({ status: 'already_subscribed' }, 200, cors);
        }
      } catch (_) { /* corrupt record — overwrite below */ }
    }

    await env.SUBSCRIBERS.put(key, JSON.stringify({
      phone,
      subscribedAt: new Date().toISOString(),
      active: true,
    }));

    return json({ status: 'subscribed' }, 200, cors);
  }

  // ── POST /api/unsubscribe ──────────────────────────────────────────────────
  if (url.pathname === '/api/unsubscribe' && request.method === 'POST') {
    if (!env.ALLOWED_ORIGIN || origin !== env.ALLOWED_ORIGIN) {
      return json({ error: 'forbidden' }, 403);
    }
    const body = await readJson(request);
    if (!body || typeof body !== 'object') return json({ error: 'invalid JSON' }, 400, cors);

    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    if (!PHONE_RE.test(phone)) {
      return json({ error: 'رقم غير صحيح' }, 400, cors);
    }

    await env.SUBSCRIBERS.delete(`sub:${phone}`);
    return json({ status: 'unsubscribed' }, 200, cors);
  }

  // ── GET /api/webhook — Meta verification handshake ─────────────────────────
  if (url.pathname === '/api/webhook' && request.method === 'GET') {
    const mode      = url.searchParams.get('hub.mode');
    const token     = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');

    if (mode === 'subscribe' && env.WEBHOOK_VERIFY_TOKEN && token && safeEqual(token, env.WEBHOOK_VERIFY_TOKEN)) {
      return new Response(challenge || '', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    return new Response('Forbidden', { status: 403 });
  }

  // ── POST /api/webhook — Incoming WhatsApp messages ─────────────────────────
  if (url.pathname === '/api/webhook' && request.method === 'POST') {
    const raw = await request.text();
    if (raw.length > 65536) return new Response('ok', { status: 200 });

    // Reject forged payloads when the app secret is configured
    if (env.APP_SECRET) {
      const ok = await verifyMetaSignature(raw, request.headers.get('X-Hub-Signature-256'), env.APP_SECRET);
      if (!ok) return new Response('Forbidden', { status: 403 });
    } else {
      console.warn('[webhook] APP_SECRET not set — signature NOT verified');
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return new Response('ok', { status: 200 });
    }

    try {
      const msg = payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
      if (msg?.type === 'text' && /^\d{7,15}$/.test(String(msg.from))) {
        const text = (msg.text?.body || '').trim().toLowerCase();
        const from = '+' + msg.from;

        // Auto-unsubscribe on keywords
        if (['إلغاء', 'stop', '0', 'الغاء'].includes(text)) {
          await env.SUBSCRIBERS.delete(`sub:${from}`);
          console.log('[webhook] Unsubscribed a subscriber');
        }
      }
    } catch (_) {}

    // Always return 200 to Meta — otherwise it retries
    return new Response('ok', { status: 200 });
  }

  return new Response('Not Found', { status: 404 });
}

// ── Export ────────────────────────────────────────────────────────────────────
export default {
  fetch:     handleRequest,
  scheduled: handleScheduled,
};
