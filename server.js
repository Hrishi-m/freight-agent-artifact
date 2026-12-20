import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Minimal .env loader (never overrides variables already present in process.env)
function loadEnvFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key || Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadEnvFile(path.join(__dirname, '.env'));

const PORT = Number.parseInt(process.env.PORT || '3000', 10) || 3000;
const HOST = (process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1')).trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const GEMINI_API_VERSION = (process.env.GEMINI_API_VERSION || 'v1beta').trim();
const ENABLE_WEB_SEARCH = (process.env.ENABLE_WEB_SEARCH || 'true').trim().toLowerCase() !== 'false';
const ACCESS_PASSWORD = (process.env.ACCESS_PASSWORD || '').trim();
const RATE_LIMIT_MAX = Math.max(1, Number.parseInt(process.env.RATE_LIMIT_MAX || '10', 10) || 10);
const RATE_LIMIT_WINDOW_MS =
  Math.max(1, Number.parseInt(process.env.RATE_LIMIT_WINDOW_MIN || '10', 10) || 10) * 60 * 1000;
const DAILY_LIMIT_MAX = Math.max(1, Number.parseInt(process.env.DAILY_LIMIT_MAX || '50', 10) || 50);
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/\/$/, ''))
    .filter(Boolean)
);
const MAX_BODY_BYTES = 16 * 1024; // 16 KB (structured shipment JSON only)

const VALID_CUR = new Set(['USD', 'INR', 'EUR', 'GBP', 'AED', 'CNY', 'SGD']);
const VALID_INCOTERMS = new Set(['EXW', 'FCA', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DDP']);
const VALID_MODES = new Set(['both', 'sea', 'air']);
const VALID_QUNITS = new Set(['pcs', 'sets', 'pairs', 'kg', 'litres', 'metres']);

const rateBuckets = new Map();
let dailyCounter = { day: new Date().toISOString().slice(0, 10), count: 0 };
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();
const ACCESS_PASSWORD_HASH = ACCESS_PASSWORD ? sha256(ACCESS_PASSWORD) : null;

function cleanText(value, maxLen) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function finitePos(value, max = 1e12) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= max ? n : 0;
}

function isAllowedOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const host = String(req.headers.host || '').toLowerCase();
  const check = (raw) => {
    try {
      const parsed = new URL(raw);
      const origin = parsed.origin.toLowerCase();
      if (ALLOWED_ORIGINS.has(origin)) return true;
      if (host && parsed.host.toLowerCase() === host) return true;
      return false;
    } catch {
      return false;
    }
  };
  const originHdr = req.headers.origin;
  if (typeof originHdr === 'string' && originHdr.trim()) {
    return check(originHdr.trim());
  }
  const refHdr = req.headers.referer;
  if (typeof refHdr === 'string' && refHdr.trim()) {
    return check(refHdr.trim());
  }
  return true;
}

function checkDailyLimit() {
  const today = new Date().toISOString().slice(0, 10);
  if (dailyCounter.day !== today) {
    dailyCounter = { day: today, count: 0 };
  }
  dailyCounter.count += 1;
  if (dailyCounter.count > DAILY_LIMIT_MAX) {
    const now = new Date();
    const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return {
      allowed: false,
      retryAfterSec: Math.max(60, Math.ceil((nextUtcMidnight - now.getTime()) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function validateShipment(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Missing shipment details.' };
  }
  const orig = cleanText(raw.orig, 200);
  const dest = cleanText(raw.dest, 200);
  const weightKg = finitePos(raw.weightKg, 1e8);
  if (!orig || !dest || !weightKg) {
    return { error: 'Add origin, destination, and a valid positive weight first.' };
  }
  const cur = VALID_CUR.has(raw.cur) ? raw.cur : 'USD';
  const incoterm = VALID_INCOTERMS.has(raw.incoterm) ? raw.incoterm : 'FOB';
  const mode = VALID_MODES.has(raw.mode) ? raw.mode : 'both';
  const qUnit = VALID_QUNITS.has(raw.qUnit) ? raw.qUnit : 'pcs';
  return {
    shipment: {
      orig,
      dest,
      item: cleanText(raw.item, 200) || 'General cargo',
      desc: cleanText(raw.desc, 1000),
      hs: cleanText(raw.hs, 30),
      qty: finitePos(raw.qty, 1e9),
      qUnit,
      weightKg,
      cbm: finitePos(raw.cbm, 1e6),
      inv: finitePos(raw.inv, 1e12),
      cur,
      incoterm,
      haz: Boolean(raw.haz),
      reefer: Boolean(raw.reefer),
      mode,
    },
  };
}

function buildResearchPrompt(s, web) {
  const unitSingular = s.qUnit.replace(/s$/, '');
  const modeLabel = s.mode === 'both' ? 'sea and air' : s.mode;
  return `You are an expert international freight forwarder, packaging engineer and customs broker. ${
    web
      ? 'Do a FRESH web search for every item below; do not rely on memory or earlier answers. '
      : 'Provide realistic, well-grounded planning estimates based on your knowledge (note that live web search is disabled, so mark figures as estimates where appropriate). '
  }Research in this order: (1) the standard export FOB price of this product at the origin, (2) the standard arrival/landed cost and the standard wholesale and retail selling price in the destination market, then (3) everything else. ${
    web
      ? 'Use web search for current freight market levels on this lane (e.g. Drewry WCI, Freightos FBX, forwarder rate reports), carriers and airlines actually serving it, the CURRENT import tariff for the HS code in the destination country (official sources such as EU TARIC, USITC HTS, CBIC India, UK Trade Tariff), and well-reviewed freight forwarders and logistics companies located near the origin and destination with their published office address, phone number and customer ratings. '
      : ''
  }Today is ${new Date().toDateString()}.

SHIPMENT
Item: ${s.item}
Details: ${s.desc || 'not specified'}
HS code given: ${s.hs || 'none – classify it (give destination national tariff line if possible)'}
Quantity: ${s.qty || 'not specified'} ${s.qUnit}
Total gross weight: ${Math.round(s.weightKg)} kg
Volume: ${s.cbm ? s.cbm + ' CBM (given)' : 'not given – estimate from the product, quantity and weight, packed for export'}
Total invoice value: ${s.cur} ${s.inv}, Incoterm ${s.incoterm}
Dangerous goods: ${
    s.haz
      ? 'yes (user confirmed)'
      : 'not specified – decide from the product whether it is dangerous goods under IMDG/IATA'
  }; temperature control: ${
    s.reefer
      ? 'yes (user confirmed)'
      : 'not specified – decide whether it needs a reefer or cold chain'
  }. If either applies, price freight, carriers and packaging for it (reefer containers, DG surcharges, DG packaging).
Origin: ${s.orig}
Destination: ${s.dest}
Modes wanted: ${modeLabel}

RULES
- All money in ${s.cur} (convert at current FX). Also give fx_inr = how many Indian rupees equal 1 ${s.cur} today.
- Freight rates are all-in freight only (incl. BAF and surcharges), excluding origin/destination local charges. Give rates for every sea equipment type even if not ideal. origin_charges and destination_charges are totals for this shipment for the recommended mode.
- Express every additional import duty or levy (social welfare surcharge, Section 301, anti-dumping, excise etc.) as ONE combined % of customs value in additional_duty_pct and explain in notes. Use MFN rates; mention any trade-agreement preference in notes.
- Suggest export packaging suited to the product and mode.
- forwarders: 4 freight forwarders or logistics companies with an office nearest the origin port/airport (side "origin") and 3 nearest the destination (side "destination"), chosen for GOOD CUSTOMER REVIEWS (e.g. Google rating 4.0+ with a healthy number of reviews) and experience on this kind of cargo. Mix specialist forwarders, customs brokers and larger logistics companies. Give the rating and review count only as you actually found them, with where (e.g. "Google"). Only include an address, phone, email or website you actually found published for that company; use null rather than guessing. Prefer the company's own website.
- market: per ${unitSingular} prices in ${s.cur}. fob_per_unit = typical export FOB price for this product and quality from the origin country; arrival_cost_per_unit = typical landed cost of comparable imports at the destination (duty paid, at warehouse); wholesale_per_unit and retail_per_unit = typical selling prices in the destination market. Give low and high of the common range.
- schemes: export incentives and duty refunds at origin (e.g. India RoDTEP, Duty Drawback, Advance Authorisation, EPCG, interest equalisation, state schemes) and import-side savings at destination (free trade agreements such as India–UAE CEPA, India–EU, GSP, CEPA certificates of origin, free zone or bonded warehouse relief). Include only those that could apply to this product and route; est_saving is your estimate for THIS shipment in ${s.cur}, or null.
- documents: every document, certificate and licence needed for export clearance at origin and import clearance at destination for this product (e.g. IEC, shipping bill, commercial invoice, packing list, B/L or AWB, certificate of origin, phytosanitary, FSSAI, BIS, CE, REACH, test reports, fumigation certificate, import licence). Plain-language purpose for each.
- Do not include any source list or citations in the JSON.
- Write notes in plain, simple language.

Reply with ONLY a JSON object, no other text, in exactly this shape (numbers as numbers, null if unknown):
{"hs_code":"","hs_description":"","dangerous_goods":{"required":false,"un_number":"","class":"","reason":"plain, short"},"temperature_control":{"required":false,"range":"e.g. 2–8 °C","reason":"plain, short"},"mode_recommendation":"sea|air","reasoning":"one plain sentence",
"sea":{"carriers":[{"name":"","why":"short"}],"transit_days":"e.g. 22-28","rates":{"LCL_per_wm":0,"20GP":0,"40GP":0,"40HC":0},"notes":""},
"air":{"carriers":[{"name":"","why":"short"}],"transit_days":"","rate_per_kg":0,"notes":""},
"origin_charges":0,"destination_charges":0,"insurance_pct":0.3,"fx_inr":0,
"origin":{"country":"","export_duty_pct":0,"taxes_notes":"export duty, GST/VAT refund or zero-rating, export incentives","documents":[""]},
"destination":{"country":"","duty_base":"CIF|FOB","basic_duty_pct":0,"additional_duty_pct":0,"additional_duty_label":"short","vat_pct":0,"vat_label":"e.g. IGST, VAT","vat_on_duty":true,"other_fees":0,"other_fees_label":"","notes":"","documents":[""]},
"packaging":{"type":"e.g. 5-ply export cartons on heat-treated pallets","units_per_package":0,"packages":0,"package_dims_cm":"LxWxH","pallets":0,"pallet_type":"e.g. ISPM-15 120x100","estimated_cbm":0,"marking":"short","notes":"","tips":[""]},
"forwarders":[{"side":"origin|destination","name":"","type":"Freight forwarder|Logistics company|Customs broker","city":"","rating":4.6,"reviews":320,"rating_site":"Google","address":"","phone":"","email":"","website":"https://...","note":"why recommended, e.g. strong reviews for LCL to Europe"}],
"market":{"fob_per_unit":{"low":0,"high":0},"arrival_cost_per_unit":{"low":0,"high":0},"wholesale_per_unit":{"low":0,"high":0},"retail_per_unit":{"low":0,"high":0},"notes":"one or two plain sentences on pricing and margin"},
"schemes":[{"side":"origin|destination","name":"","benefit":"e.g. 1.2% of FOB refunded as duty credit","est_saving":0,"eligibility":"short","how":"short"}],
"documents":[{"name":"","side":"origin|destination|both","type":"document|certificate|licence","purpose":"plain"}],
"warnings":[""],"as_of":"month year"}`;
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isAuthorized(req) {
  if (!ACCESS_PASSWORD_HASH) return true;
  let supplied = '';
  const hdr = req.headers['x-access-password'];
  const auth = req.headers.authorization;
  if (typeof hdr === 'string') {
    supplied = hdr;
  } else if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    supplied = auth.slice(7).trim();
  }
  if (!supplied) return false;
  return crypto.timingSafeEqual(sha256(supplied), ACCESS_PASSWORD_HASH);
}

function checkRateLimit(req) {
  const now = Date.now();
  // Prune stale entries occasionally to bound memory usage
  if (rateBuckets.size > 500) {
    for (const [ip, entry] of rateBuckets) {
      if (now >= entry.resetAt) rateBuckets.delete(ip);
    }
  }
  const ip = getClientIp(req);
  let bucket = rateBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_LIMIT_MAX) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/places.json', { file: 'places.json', type: 'application/json; charset=utf-8' }],
]);

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;

    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (done) return;
      done = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body.'), { status: 400 }));
      }
    });

    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function extractGroundingSummary(groundingMetadata) {
  if (!groundingMetadata || typeof groundingMetadata !== 'object') return null;
  const queries = Array.isArray(groundingMetadata.webSearchQueries)
    ? groundingMetadata.webSearchQueries.filter((q) => typeof q === 'string' && q.trim())
    : [];
  const chunks = Array.isArray(groundingMetadata.groundingChunks)
    ? groundingMetadata.groundingChunks
        .map((c) => c?.web)
        .filter((w) => w && typeof w.uri === 'string' && /^https?:\/\//i.test(w.uri))
        .map((w) => ({ title: w.title || w.uri, uri: w.uri }))
    : [];
  const seen = new Set();
  const sources = [];
  for (const s of chunks) {
    if (seen.has(s.uri)) continue;
    seen.add(s.uri);
    sources.push(s);
    if (sources.length >= 12) break;
  }
  if (!queries.length && !sources.length) return null;
  return { queries, sources };
}

function mapGeminiError(status, rawText) {
  let detail = '';
  try {
    const parsed = JSON.parse(rawText);
    detail = parsed?.error?.message || '';
  } catch {
    detail = String(rawText || '').slice(0, 300);
  }
  if (status === 401 || status === 403) {
    return {
      code: 'auth_error',
      message: `Gemini API rejected the API key (${status}). Check GEMINI_API_KEY in .env.`,
    };
  }
  if (status === 429) {
    return {
      code: 'rate_limited',
      message: ENABLE_WEB_SEARCH
        ? 'Gemini API quota reached (Google Search grounding may require a billed plan). Set ENABLE_WEB_SEARCH=false in .env to run without live web search, or enable billing in Google AI Studio.'
        : 'Gemini API rate limit or quota reached. Wait a moment and try again.',
    };
  }
  if (status === 404) {
    return {
      code: 'model_not_found',
      message: `Model "${GEMINI_MODEL}" was not found (${status}). Update GEMINI_MODEL in .env.`,
    };
  }
  return {
    code: 'upstream_error',
    message: detail ? `Gemini API error (${status}): ${detail}` : `Gemini API error (${status}).`,
  };
}

async function handleResearch(req, res) {
  if (!isAllowedOrigin(req)) {
    return sendJson(res, 403, {
      error: 'Cross-origin requests are not allowed.',
      code: 'origin_denied',
    });
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, {
      error: 'Access password required or incorrect.',
      code: 'auth_required',
    });
  }

  const limit = checkRateLimit(req);
  if (!limit.allowed) {
    const body = JSON.stringify({
      error: `Too many requests. Please wait about ${Math.ceil(limit.retryAfterSec / 60)} min and try again.`,
      code: 'rate_limited',
    });
    res.writeHead(429, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Retry-After': String(limit.retryAfterSec),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
    return;
  }

  const daily = checkDailyLimit();
  if (!daily.allowed) {
    const body = JSON.stringify({
      error: 'Daily usage limit reached for this demo. Please try again tomorrow (UTC).',
      code: 'daily_limit_reached',
    });
    res.writeHead(429, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Retry-After': String(daily.retryAfterSec),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
    return;
  }

  if (!GEMINI_API_KEY) {
    return sendJson(res, 503, {
      error: 'GEMINI_API_KEY is not configured. Copy .env.example to .env, add your Gemini API key, and restart the server.',
      code: 'not_configured',
    });
  }

  let body;
  try {
    body = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message });
  }

  const { shipment, error: validationError } = validateShipment(body?.shipment);
  if (validationError) {
    return sendJson(res, 400, { error: validationError, code: 'invalid_shipment' });
  }
  const promptText = buildResearchPrompt(shipment, ENABLE_WEB_SEARCH);

  // Open SSE stream to client
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, no-transform',
    Connection: 'keep-alive',
    'X-Content-Type-Options': 'nosniff',
  });
  res.flushHeaders?.();

  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  res.on('close', onClose);

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [{ text: promptText }],
      },
    ],
    // Note: Do not combine responseMimeType: 'application/json' with google_search tool
    // because some Gemini models reject that combination with HTTP 400.
    generationConfig: {
      temperature: 0.2,
    },
  };
  if (ENABLE_WEB_SEARCH) {
    payload.tools = [{ google_search: {} }];
  }

  const endpoint = `https://generativelanguage.googleapis.com/${encodeURIComponent(
    GEMINI_API_VERSION
  )}/models/${encodeURIComponent(GEMINI_MODEL)}:streamGenerateContent?alt=sse`;

  try {
    writeSse(res, 'status', {
      phase: ENABLE_WEB_SEARCH ? 'searching' : 'estimating',
      model: GEMINI_MODEL,
      webSearch: ENABLE_WEB_SEARCH,
    });

    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY,
      },
      body: JSON.stringify(payload),
      signal: abortController.signal,
    });

    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => '');
      const mapped = mapGeminiError(upstream.status, errText);
      writeSse(res, 'error', mapped);
      res.end();
      return;
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let fullText = '';
    let lastGrounding = null;
    let sawSearch = false;

    const processEventBlock = (block) => {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (!dataLines.length) return;
      const raw = dataLines.join('\n').trim();
      if (!raw || raw === '[DONE]') return;

      let json;
      try {
        json = JSON.parse(raw);
      } catch {
        return;
      }

      if (json.error) {
        writeSse(res, 'error', {
          code: 'upstream_error',
          message: json.error.message || 'Gemini stream error.',
        });
        return;
      }

      const candidate = json.candidates?.[0];
      if (!candidate) return;

      if (candidate.groundingMetadata) {
        lastGrounding = candidate.groundingMetadata;
        if (
          !sawSearch &&
          Array.isArray(candidate.groundingMetadata.webSearchQueries) &&
          candidate.groundingMetadata.webSearchQueries.length
        ) {
          sawSearch = true;
          writeSse(res, 'status', {
            phase: 'searching',
            queries: candidate.groundingMetadata.webSearchQueries.length,
          });
        }
      }

      const parts = candidate.content?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          // Skip internal reasoning/thought parts emitted by thinking models
          if (part?.thought) continue;
          if (typeof part?.text === 'string' && part.text.length > 0) {
            fullText += part.text;
            writeSse(res, 'chunk', { delta: part.text, length: fullText.length });
          }
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        processEventBlock(block);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      processEventBlock(buffer);
    }

    if (!fullText.trim()) {
      writeSse(res, 'error', {
        code: 'empty_response',
        message: 'Gemini returned an empty response. Please run the agent again.',
      });
    } else {
      writeSse(res, 'done', {
        text: fullText,
        grounding: extractGroundingSummary(lastGrounding),
      });
    }
    res.end();
  } catch (err) {
    if (err?.name === 'AbortError') {
      if (!res.writableEnded) res.end();
      return;
    }
    writeSse(res, 'error', {
      code: 'network_error',
      message: `Could not reach Gemini API: ${err?.message || err}`,
    });
    if (!res.writableEnded) res.end();
  } finally {
    res.off('close', onClose);
  }
}

function serveStatic(req, res, pathname) {
  const entry = STATIC_FILES.get(pathname);
  if (!entry) {
    sendJson(res, 404, { error: 'Not found.' });
    return;
  }
  const fullPath = path.join(__dirname, entry.file);
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      sendJson(res, err.code === 'ENOENT' ? 404 : 500, { error: 'File unavailable.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': entry.type,
      'Content-Length': content.length,
      'Cache-Control': pathname === '/places.json' ? 'public, max-age=86400' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(content);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(res, 200, {
      ok: true,
      configured: Boolean(GEMINI_API_KEY),
      model: GEMINI_MODEL,
      webSearch: ENABLE_WEB_SEARCH,
      authRequired: Boolean(ACCESS_PASSWORD_HASH),
    });
  }

  if (pathname === '/api/research' && req.method === 'POST') {
    return void handleResearch(req, res);
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(req, res, pathname);
  }

  return sendJson(res, 405, { error: 'Method not allowed.' });
});

server.listen(PORT, HOST, () => {
  const status = GEMINI_API_KEY ? 'configured' : 'MISSING GEMINI_API_KEY';
  const auth = ACCESS_PASSWORD_HASH ? 'password-protected' : 'open';
  console.log(`Freight & landed cost agent running at http://${HOST}:${PORT}`);
  console.log(
    `Gemini API: ${status} | model=${GEMINI_MODEL} | webSearch=${ENABLE_WEB_SEARCH} | auth=${auth} | rateLimit=${RATE_LIMIT_MAX}/${RATE_LIMIT_WINDOW_MS / 60000}m | dailyLimit=${DAILY_LIMIT_MAX}`
  );
});
