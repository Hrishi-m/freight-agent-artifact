# Freight & Landed Cost Agent

A zero-dependency Node.js web app that runs the freight and landed cost research agent live using the **Google Gemini API** with **Google Search grounding**.

## Setup

1. Copy `.env.example` to `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Add your Google Gemini API key to `.env`:
   ```env
   GEMINI_API_KEY=your_api_key_here
   ```
3. Start the server (Node.js 18+ required; no `npm install` needed):
   ```powershell
   npm start
   ```
4. Open `http://127.0.0.1:3000` in your browser.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | *(required)* | Your Google AI Studio / Gemini API key (kept server-side only). |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model ID used for research (e.g. `gemini-3.5-flash-lite`, `gemini-3.5-flash`, `gemini-3.8-flash`). |
| `GEMINI_API_VERSION` | `v1beta` | Gemini REST API version. |
| `ENABLE_WEB_SEARCH` | `true` | Enables Google Search grounding (`tools: [{ google_search: {} }]`). Set to `false` if your API key is on a tier without search grounding quota (`.env.example` defaults to `false`). |
| `ACCESS_PASSWORD` | *(empty)* | Optional password required by `/api/research`. Leave blank for a passwordless site. |
| `RATE_LIMIT_MAX` | `10` | Maximum `/api/research` requests per IP per window. |
| `RATE_LIMIT_WINDOW_MIN` | `10` | Rate limit window length in minutes. |
| `DAILY_LIMIT_MAX` | `50` | Maximum total `/api/research` requests across all visitors per UTC day. |
| `ALLOWED_ORIGINS` | *(empty)* | Optional comma-separated extra origins allowed to call `/api/research` (same-origin is always allowed). |
| `HOST` | `127.0.0.1` | Host interface to bind (`0.0.0.0` automatically when `RENDER` is set). |
| `PORT` | `3000` | Port to listen on. |

## Deploy to Render

1. Push this repo to a private GitHub repository (`.gitignore` already excludes `.env`).
2. In Render, click **New → Blueprint** and select the repo — Render reads [render.yaml](render.yaml) automatically.
3. When prompted, enter **`GEMINI_API_KEY`** (your Gemini API key from Google AI Studio). The site is passwordless by default and protected by a server-side prompt builder, same-origin checks, per-IP rate limiting, and a global daily cap. (If you ever want a password later, add `ACCESS_PASSWORD` in Render’s **Environment** tab.)
4. Click **Apply** and open your live `https://...onrender.com` URL.

*(On Render's free tier, the service sleeps after ~15 minutes of inactivity and takes ~30–60s to wake on the first visit. Rate-limit counters are in-memory and reset on restart.)*

## API Endpoints

- `GET /api/health` — Returns `{ ok, configured, model, webSearch }` (never exposes the API key).
- `POST /api/research` — Accepts structured `{ shipment }` fields (no arbitrary prompt text), builds the Gemini prompt server-side, and streams Server-Sent Events (`status`, `chunk`, `done`, `error`) from Gemini's `:streamGenerateContent?alt=sse` endpoint. Supports cancellation via request abort / Stop button.

## Notes

- Static file serving is strictly allow-listed to `/` (`index.html`) and `/places.json`, so `.env` and `server.js` cannot be fetched over HTTP.
- If you see a `404` model error, update `GEMINI_MODEL` in `.env` to a current search-capable model available on your Gemini API key.
- When `ENABLE_WEB_SEARCH=true`, the server omits `responseMimeType: "application/json"` because some Gemini models reject combining structured JSON MIME mode with the `google_search` tool; the frontend parses the JSON block from the streamed text.
