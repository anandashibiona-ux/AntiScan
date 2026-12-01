# Ask Gemini AutoScan — Vercel Backend

Lightweight, serverless-only backend built for **Vercel** (no `tesseract.js` / local OCR binary bloat). Uses Gemini multimodal directly on screenshots and accessible DOM text.

## Endpoints

- `GET /` — Service summary
- `GET /health` — Health check (`{ ok, model, hasApiKey, supportsSettingsApi: false }`)
- `GET /api/settings` — Read-only model & masked API key status
- `POST /api/scan` — Region screenshot scan (`{ image }`)
- `POST /api/autoscan` — Full viewport AutoScan (`{ image, domText, firstOnly }`)

## Deploy to Vercel (Dashboard / GitHub)

1. Push this repository to GitHub (or upload `vercel-backend` as its own repository).
2. Open [Vercel Dashboard](https://vercel.com/new) and import the repository.
3. Under **Root Directory**, click **Edit** and select `vercel-backend` (if importing the monorepo) or leave `.` (if importing `vercel-backend` directly).
4. Add **Environment Variables**:
   - `GEMINI_API_KEY`: your Gemini API key
   - `GEMINI_MODEL`: `gemini-3.5-flash-lite` (or `gemini-3.6-flash`, etc.)
   - `GEMINI_FALLBACK_MODELS` *(optional)*: comma-separated fallback model IDs
5. Click **Deploy**.
6. Verify `https://<your-app>.vercel.app/health` returns `{ "ok": true, ... }`.
7. In the Chrome extension overlay, click **⚙ Server Settings**, enter `https://<your-app>.vercel.app`, click **Test**, and click **Save Settings**.
