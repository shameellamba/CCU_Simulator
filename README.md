# CCU Simulator — ISCCM Critical Care Terminal

Interactive, text-based 12-hour ICU night-shift clinical simulation grounded in the *ISCCM Textbook of Critical Care Medicine (2nd Edition, Vols 1–3)*, paired with a zero-dependency locked Node.js proxy (`server.mjs`) for safe public hosting.

## Security & Quota Architecture
- **Server-side API Key**: `GEMINI_API_KEY` stays strictly on the server (never sent to or stored in players' browsers).
- **Locked Simulation Engine**: `server.mjs` extracts and enforces `SYSTEM_PROMPT` and `RESPONSE_SCHEMA` directly from `ccu_simulator.html` on every `POST /api/turn` call.
- **Public Model Lock**: Proxy requests are restricted to Flash models (`gemini-3-flash-preview`, `gemini-2.5-flash`) unless `ALLOW_PRO_MODEL=1` is set.
- **Multi-Layer Rate & Quota Limits**:
  - `RATE_LIMIT_MAX_REQUESTS` (default `20` requests / minute / IP)
  - `DAILY_IP_LIMIT` (default `120` turns / UTC day / player IP)
  - `DAILY_GLOBAL_LIMIT` (default `1500` turns / UTC day total)
- **Optional BYO-Key Fallback**: If a player hits the daily server quota, the UI offers a one-click option to enter their own Gemini API key in their browser's `localStorage` and keep playing.

---

## Local Development

```bash
cp .env.example .env
# Add GEMINI_API_KEY=... inside .env
node server.mjs
```

Open `http://127.0.0.1:8000`.

---

## Deploy Online (For Public Players)

Before deploying, lock down your key in **Google Cloud Console → APIs & Services → Credentials**:
1. Restrict the key to **Generative Language API** only.
2. Set a daily/monthly quota or billing budget alert.

### Option A: Render (Recommended — Free Tier / Blueprint)
1. Initialize Git and push this folder to a GitHub repository (`.gitignore` already excludes `.env`):
   ```bash
   git init
   git add .
   git commit -m "Initial CCU Simulator deployment"
   ```
2. In Render, click **New → Blueprint** (or **New → Web Service**), connect your GitHub repo, and Render will pick up `render.yaml` (`npm start`, health check `/api/health`).
3. Add `GEMINI_API_KEY` under **Environment → Secret/Environment Variables** and deploy.

### Option B: Railway
1. Push to GitHub and create a new Railway project from the repo (`package.json` runs `npm start`).
2. In Railway **Variables**, add `GEMINI_API_KEY` (and optionally `DAILY_IP_LIMIT`, `DAILY_GLOBAL_LIMIT`).
3. Generate a public domain under **Settings → Networking**.

### Option C: Fly.io
1. Install `flyctl` and run `fly launch` (detects `Dockerfile` automatically; port `8000`).
2. Set your secret key:
   ```bash
   fly secrets set GEMINI_API_KEY="your_key_here"
   ```
3. Deploy with `fly deploy`.

---

## Environment Variables

| Variable | Default (Local / Cloud) | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | *(required)* | Gemini API key held server-side |
| `PORT` | `8000` | HTTP listening port |
| `HOST` | `127.0.0.1` / `0.0.0.0` (cloud) | Bind address |
| `TRUST_PROXY` | `0` / `1` (cloud) | Read real player IP from `X-Forwarded-For` / `CF-Connecting-IP` / `Fly-Client-IP` |
| `RATE_LIMIT_MAX_REQUESTS` | `20` | Burst limit per IP per minute |
| `DAILY_IP_LIMIT` | `120` | Max turns per IP per UTC day |
| `DAILY_GLOBAL_LIMIT` | `1500` | Max total turns per UTC day across all players |
| `ALLOW_PRO_MODEL` | `0` | Set `1` to allow `gemini-2.5-pro` via proxy |
