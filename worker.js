import {
  extractCoordsFromText,
  extractCoordsFromUrl,
  extractPlaceName,
  isAllowedMapHost,
  parseMapLink,
} from './js/map-link.js';
import { HttpError } from './server/http.js';
import { handleAccountBootstrap, handleAccountDelete } from './server/account.js';
import { handleSpotModerate, handleUserDelete, handleUserRole, handleUserStatus } from './server/admin.js';
import { handleMediaDiscard, handleMediaUpload, serveMedia } from './server/media.js';
import { handlePushRegister, handlePushSend } from './server/push.js';
import { handleReelComment, handleReelDelete, handleReelPublish } from './server/reels.js';
import { serviceAccount } from './server/context.js';

/** GET /api/health: is this Worker wired (service account on the right project, R2 bound)? No secrets. */
export function handleHealth(request, env) {
  const sa = serviceAccount(env);
  const project = String(env?.FIREBASE_PROJECT_ID || '').trim();
  return {
    backend: Boolean(sa && project && project === sa.project_id),
    media: Boolean(env?.MEDIA),
    project: project || sa?.project_id || null,
  };
}

const MAX_REDIRECTS = 5;
const MAX_URL_LEN = 2048;
const FETCH_TIMEOUT_MS = 8000;
const MAX_HTML = 200_000;
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
/** Link-preview UA — Google often 302s maps.app.goo.gl instead of serving the JS SPA. */
const EXPAND_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

const NAV_HEADERS = {
  'User-Agent': EXPAND_UA,
  Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,he;q=0.8',
  'Cache-Control': 'no-cache',
};

/**
 * Origins that may call /api/* from a browser/WebView. The iOS/Android apps (Capacitor) run on
 * capacitor://localhost (iOS) and https://localhost (Android). Override/extend with the Worker var
 * ALLOWED_ORIGINS (comma separated). docs/native-apps.md
 */
export const DEFAULT_ALLOWED_ORIGINS = [
  'capacitor://localhost',
  'https://localhost',
  'http://localhost',
  'http://localhost:5173',
  'http://localhost:4173',
  'https://senders.aviz.co.il',
  'https://dev.senders.aviz.co.il',
  'https://senders-ops.ilay-zloof.workers.dev',
  'https://senders-dev.ilay-zloof.workers.dev',
];

export function allowedOrigins(env) {
  const extra = String(env?.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
}

/**
 * CORS headers for a request. Public endpoints (maps resolver) keep `*` for unknown origins, as
 * before; authenticated endpoints (`strict`) only answer allowed origins.
 */
export function corsHeaders(request, env, { strict = false } = {}) {
  const origin = request?.headers?.get?.('Origin') || '';
  const allowed = origin && allowedOrigins(env).has(origin);
  const headers = {
    'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, x-push-secret',
    'access-control-max-age': '86400',
  };
  if (allowed) {
    headers['access-control-allow-origin'] = origin;
    headers.vary = 'Origin';
  } else if (!strict) {
    headers['access-control-allow-origin'] = '*';
  }
  return headers;
}

function json(body, status = 200, cors = corsHeaders(null, null)) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...cors,
    },
  });
}

function normalizeCandidate(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > MAX_URL_LEN) return null;
  if (/^waze:/i.test(text)) {
    return text.replace(/^waze:\/\//i, 'https://waze.com/');
  }
  if (/^geo:/i.test(text)) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!isAllowedMapHost(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function parseIfAllowed(href) {
  try {
    const url = new URL(href);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && isAllowedMapHost(url.hostname)) {
      const coords = extractCoordsFromUrl(url);
      const name = extractPlaceName(url);
      if (coords) return { url: url.href, ...coords, name };
      return { url: url.href, name };
    }
  } catch {
    /* ignore */
  }
  return null;
}

function coordsFromHtml(html, baseHref) {
  const slice = String(html || '').slice(0, MAX_HTML);
  const canonical =
    slice.match(/rel=["']canonical["'][^>]*href=["']([^"']+)/i)?.[1]
    || slice.match(/href=["']([^"']+)["'][^>]*rel=["']canonical["']/i)?.[1]
    || slice.match(/property=["']og:url["'][^>]*content=["']([^"']+)/i)?.[1]
    || slice.match(/content=["']([^"']+)["'][^>]*property=["']og:url["']/i)?.[1];

  if (canonical) {
    try {
      const abs = new URL(canonical, baseHref).href;
      const parsed = parseIfAllowed(abs);
      if (parsed?.lat != null) return parsed;
    } catch {
      /* ignore */
    }
  }

  const fromText = extractCoordsFromText(slice);
  if (fromText) {
    let name = '';
    try {
      name = extractPlaceName(new URL(baseHref));
    } catch {
      /* ignore */
    }
    return { url: baseHref, ...fromText, name };
  }
  return null;
}

function assertAllowedUrl(href) {
  let target;
  try {
    target = new URL(href);
  } catch {
    throw new Error('invalid');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error('invalid');
  }
  if (!isAllowedMapHost(target.hostname)) {
    throw new Error('invalid');
  }
  return target;
}

function locationFromResponse(res, base) {
  const location = res.headers.get('Location');
  if (res.status >= 300 && res.status < 400 && location) {
    return new URL(location, base).href;
  }
  return null;
}

async function followRedirects(startHref) {
  let current = startHref;
  let lastHtml = '';
  let lastUrl = startHref;

  for (let i = 0; i < MAX_REDIRECTS; i++) {
    const target = assertAllowedUrl(current);

    const head = await fetch(target.href, {
      method: 'HEAD',
      redirect: 'manual',
      headers: NAV_HEADERS,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }).catch(() => null);

    if (head) {
      const hop = locationFromResponse(head, target);
      if (hop) {
        lastUrl = hop;
        if (parseIfAllowed(hop)?.lat != null) {
          return { url: hop, html: '' };
        }
        current = hop;
        continue;
      }
    }

    const res = await fetch(target.href, {
      method: 'GET',
      redirect: 'manual',
      headers: NAV_HEADERS,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    lastUrl = target.href;
    const hop = locationFromResponse(res, target);
    if (hop) {
      lastUrl = hop;
      if (parseIfAllowed(hop)?.lat != null) {
        return { url: hop, html: '' };
      }
      current = hop;
      continue;
    }

    if (res.ok) {
      lastHtml = await res.text();
    }
    break;
  }

  if (!extractCoordsFromUrl(lastUrl)) {
    try {
      const followed = await fetch(assertAllowedUrl(startHref).href, {
        method: 'GET',
        redirect: 'follow',
        headers: { ...NAV_HEADERS, 'User-Agent': BROWSER_UA },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const finalHref = followed.url || lastUrl;
      assertAllowedUrl(finalHref);
      lastUrl = finalHref;
      if (followed.ok && !lastHtml) {
        lastHtml = await followed.text();
      } else if (followed.ok && extractCoordsFromUrl(finalHref) == null) {
        lastHtml = await followed.text();
      }
    } catch {
      /* keep manual-follow result */
    }
  }

  return { url: lastUrl, html: lastHtml };
}

async function expandMapUrl(raw) {
  const local = parseMapLink(raw);
  if (local.lat != null && local.lng != null) {
    return {
      url: String(raw).trim(),
      lat: local.lat,
      lng: local.lng,
      name: local.name || '',
    };
  }

  const start = normalizeCandidate(raw);
  if (!start) {
    return { error: 'invalid' };
  }

  const { url: finalUrl, html } = await followRedirects(start);
  const fromFinal = parseIfAllowed(finalUrl);
  if (fromFinal?.lat != null) {
    return {
      url: finalUrl,
      lat: fromFinal.lat,
      lng: fromFinal.lng,
      name: fromFinal.name || '',
    };
  }

  if (html) {
    const fromHtml = coordsFromHtml(html, finalUrl);
    if (fromHtml?.lat != null) {
      return {
        url: fromHtml.url || finalUrl,
        lat: fromHtml.lat,
        lng: fromHtml.lng,
        name: fromHtml.name || fromFinal?.name || '',
      };
    }
    if (fromHtml?.url && fromHtml.url !== finalUrl) {
      const again = parseIfAllowed(fromHtml.url);
      if (again?.lat != null) {
        return {
          url: again.url,
          lat: again.lat,
          lng: again.lng,
          name: again.name || '',
        };
      }
    }
  }

  return {
    url: finalUrl,
    error: 'no_coords',
    name: fromFinal?.name || '',
  };
}

async function readRequestUrl(request) {
  if (request.method !== 'POST') return '';
  const ct = request.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const body = await request.json().catch(() => ({}));
    return body?.url || '';
  }
  const form = await request.formData().catch(() => null);
  return form?.get('url') || '';
}

async function handleResolveMapsUrl(request, env) {
  const cors = corsHeaders(request, env);
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== 'POST') {
    return json({ error: 'method' }, 405, cors);
  }

  const raw = await readRequestUrl(request);
  if (!raw) {
    return json({ error: 'invalid' }, 400, cors);
  }

  try {
    const result = await expandMapUrl(raw);
    if (result.lat != null && result.lng != null) {
      return json({
        url: result.url,
        lat: result.lat,
        lng: result.lng,
        name: result.name || '',
      }, 200, cors);
    }
    if (result.error === 'invalid') {
      return json({ error: 'invalid' }, 400, cors);
    }
    return json({
      url: result.url || '',
      error: 'no_coords',
      name: result.name || '',
    }, 422, cors);
  } catch {
    return json({ error: 'expand_failed' }, 502, cors);
  }
}

function isMapsResolvePath(pathname) {
  return pathname === '/api/resolve-maps-url' || pathname === '/api/expand-map-url';
}

/**
 * Authenticated JSON endpoints (Firebase ID token in Authorization: Bearer). Strict CORS: only the
 * allowed origins (incl. the Capacitor apps) get CORS headers. docs/native-apps.md "Worker API".
 */
export const API_ROUTES = {
  '/api/health': handleHealth,
  '/api/account/bootstrap': handleAccountBootstrap,
  '/api/account/delete': handleAccountDelete,
  '/api/media/upload': handleMediaUpload,
  '/api/media/discard': handleMediaDiscard,
  '/api/reels/publish': handleReelPublish,
  '/api/reels/delete': handleReelDelete,
  '/api/reels/comment': handleReelComment,
  '/api/admin/users/status': handleUserStatus,
  '/api/admin/users/role': handleUserRole,
  '/api/admin/users/delete': handleUserDelete,
  '/api/admin/spots/moderate': handleSpotModerate,
  '/api/push/register': handlePushRegister,
  '/api/push/send': handlePushSend,
};

export async function handleApi(request, env, handler, ctx) {
  const cors = corsHeaders(request, env, { strict: true });
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }
  try {
    const out = await handler(request, env, ctx);
    return json(out ?? { ok: true }, 200, cors);
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status >= 500) console.error(JSON.stringify({ event: 'api_error', path: new URL(request.url).pathname, code: err.code, detail: err.detail }));
      return json({ error: err.code }, err.status, cors);
    }
    console.error(JSON.stringify({ event: 'api_crash', path: new URL(request.url).pathname, message: String(err?.message || err) }));
    return json({ error: 'server_error' }, 500, cors);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (isMapsResolvePath(url.pathname)) {
      return handleResolveMapsUrl(request, env);
    }
    const route = API_ROUTES[url.pathname];
    if (route) {
      return handleApi(request, env, route, ctx);
    }
    if (url.pathname.startsWith('/media/')) {
      return serveMedia(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
