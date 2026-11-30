import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HTML_PATH = path.join(__dirname, 'ccu_simulator.html');
const ENV_PATH = path.join(__dirname, '.env');

const IS_CLOUD = Boolean(
    process.env.PORT ||
    process.env.RENDER ||
    process.env.RAILWAY_ENVIRONMENT ||
    process.env.FLY_APP_NAME
);
const HOST = process.env.HOST || (IS_CLOUD ? '0.0.0.0' : '127.0.0.1');
const PORT = Number(process.env.PORT || 8000);
const TRUST_PROXY = process.env.TRUST_PROXY ? process.env.TRUST_PROXY === '1' : IS_CLOUD;

const DEFAULT_MODEL = 'gemini-3-flash-preview';
const ALLOWED_MODELS = new Set(
    process.env.ALLOW_PRO_MODEL === '1'
        ? ['gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-pro']
        : ['gemini-3-flash-preview', 'gemini-2.5-flash']
);

const MAX_BODY_BYTES = 512 * 1024;
const MAX_TURNS = 80;
const MAX_USER_PART_CHARS = 4000;
const MAX_MODEL_PART_CHARS = 32000;

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = Math.max(1, Number(process.env.RATE_LIMIT_MAX_REQUESTS || 20));
const DAILY_IP_LIMIT = Math.max(1, Number(process.env.DAILY_IP_LIMIT || 120));
const DAILY_GLOBAL_LIMIT = Math.max(1, Number(process.env.DAILY_GLOBAL_LIMIT || 1500));
const MAX_TRACKED_IPS = 10_000;

const burstBuckets = new Map();
const dailyIpBuckets = new Map();
let globalDailyBucket = { day: getUtcDayKey(), count: 0 };

function getUtcDayKey(now = new Date()) {
    return now.toISOString().slice(0, 10);
}

function getNextUtcMidnightIso(now = new Date()) {
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
    return next.toISOString();
}

/**
 * Load GEMINI_API_KEY from process.env or a local .env file without external deps.
 */
function loadApiKey() {
    if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
        return process.env.GEMINI_API_KEY.trim();
    }
    if (!fs.existsSync(ENV_PATH)) return '';

    const lines = fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (key === 'GEMINI_API_KEY' && val) {
            return val;
        }
    }
    return '';
}

/**
 * Extract the canonical SYSTEM_PROMPT and RESPONSE_SCHEMA from ccu_simulator.html
 * so the server enforces them as the single source of truth.
 */
function loadLockedSimConfig() {
    const html = fs.readFileSync(HTML_PATH, 'utf8');
    const startIdx = html.indexOf('// 2. CORE SYSTEM PROMPT');
    const endIdx = html.indexOf('// 4. ELABORATE CATEGORIZED');
    if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
        throw new Error('Could not locate SYSTEM_PROMPT / RESPONSE_SCHEMA block in ccu_simulator.html');
    }

    const slice = html.slice(startIdx, endIdx) + '\nthis.__SIM_EXPORT = { SYSTEM_PROMPT, RESPONSE_SCHEMA };';
    const ctx = vm.createContext({});
    vm.runInContext(slice, ctx);
    if (!ctx.__SIM_EXPORT?.SYSTEM_PROMPT || !ctx.__SIM_EXPORT?.RESPONSE_SCHEMA) {
        throw new Error('Failed to extract SYSTEM_PROMPT or RESPONSE_SCHEMA');
    }
    return ctx.__SIM_EXPORT;
}

function getSecurityHeaders() {
    return {
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY'
    };
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
    const body = JSON.stringify(data);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...getSecurityHeaders(),
        ...extraHeaders
    });
    res.end(body);
}

function getClientIp(req) {
    if (TRUST_PROXY) {
        const flyIp = req.headers['fly-client-ip'];
        if (typeof flyIp === 'string' && flyIp.trim()) return flyIp.trim();

        const cfIp = req.headers['cf-connecting-ip'];
        if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();

        const xff = req.headers['x-forwarded-for'];
        if (typeof xff === 'string' && xff.trim()) {
            const first = xff.split(',')[0].trim();
            if (first) return first;
        }
    }
    return req.socket.remoteAddress || 'local';
}

function pruneBucketsIfNeeded(currentDay, nowMs) {
    if (burstBuckets.size > MAX_TRACKED_IPS) {
        for (const [ip, bucket] of burstBuckets.entries()) {
            if (nowMs > bucket.resetAt) burstBuckets.delete(ip);
        }
        if (burstBuckets.size > MAX_TRACKED_IPS) burstBuckets.clear();
    }
    if (dailyIpBuckets.size > MAX_TRACKED_IPS) {
        for (const [ip, bucket] of dailyIpBuckets.entries()) {
            if (bucket.day !== currentDay) dailyIpBuckets.delete(ip);
        }
        if (dailyIpBuckets.size > MAX_TRACKED_IPS) dailyIpBuckets.clear();
    }
}

/**
 * Enforce burst, per-IP daily, and global daily quotas atomically.
 * Returns null if allowed, or an error descriptor object if blocked.
 */
function checkAndConsumeQuota(clientIp) {
    const now = new Date();
    const nowMs = now.getTime();
    const dayKey = getUtcDayKey(now);
    const resetsAt = getNextUtcMidnightIso(now);

    pruneBucketsIfNeeded(dayKey, nowMs);

    if (globalDailyBucket.day !== dayKey) {
        globalDailyBucket = { day: dayKey, count: 0 };
    }
    if (globalDailyBucket.count >= DAILY_GLOBAL_LIMIT) {
        return {
            code: 'GLOBAL_DAILY_QUOTA',
            error: `Daily public server quota (${DAILY_GLOBAL_LIMIT} turns) reached. Resets at ${resetsAt}, or enter your own Gemini API key in API / Data to continue.`,
            resetsAt,
            remainingIp: 0
        };
    }

    let ipDaily = dailyIpBuckets.get(clientIp);
    if (!ipDaily || ipDaily.day !== dayKey) {
        ipDaily = { day: dayKey, count: 0 };
        dailyIpBuckets.set(clientIp, ipDaily);
    }
    if (ipDaily.count >= DAILY_IP_LIMIT) {
        return {
            code: 'IP_DAILY_QUOTA',
            error: `Daily per-player quota (${DAILY_IP_LIMIT} turns) reached for your connection. Resets at ${resetsAt}, or enter your own Gemini API key in API / Data to keep playing.`,
            resetsAt,
            remainingIp: 0
        };
    }

    let burst = burstBuckets.get(clientIp);
    if (!burst || nowMs > burst.resetAt) {
        burst = { count: 0, resetAt: nowMs + RATE_LIMIT_WINDOW_MS };
        burstBuckets.set(clientIp, burst);
    }
    if (burst.count >= RATE_LIMIT_MAX_REQUESTS) {
        return {
            code: 'BURST_RATE_LIMIT',
            error: 'Too many requests in a short window. Please wait a few seconds before sending more orders.',
            resetsAt: new Date(burst.resetAt).toISOString(),
            remainingIp: Math.max(0, DAILY_IP_LIMIT - ipDaily.count)
        };
    }

    burst.count += 1;
    ipDaily.count += 1;
    globalDailyBucket.count += 1;

    return {
        allowed: true,
        remainingIp: Math.max(0, DAILY_IP_LIMIT - ipDaily.count)
    };
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                const err = new Error('Payload too large.');
                err.statusCode = 413;
                reject(err);
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf8');
                resolve(JSON.parse(raw));
            } catch {
                const err = new Error('Invalid JSON request body.');
                err.statusCode = 400;
                reject(err);
            }
        });
        req.on('error', reject);
    });
}

function sanitizeContents(contents) {
    if (!Array.isArray(contents) || contents.length === 0 || contents.length > MAX_TURNS) {
        return null;
    }
    if (contents[0]?.role !== 'user') {
        return null;
    }

    const clean = [];
    for (const turn of contents) {
        if (!turn || (turn.role !== 'user' && turn.role !== 'model') || !Array.isArray(turn.parts) || turn.parts.length === 0) {
            return null;
        }
        const maxChars = turn.role === 'user' ? MAX_USER_PART_CHARS : MAX_MODEL_PART_CHARS;
        const cleanParts = [];
        for (const part of turn.parts) {
            if (!part || typeof part.text !== 'string' || !part.text.trim() || part.text.length > maxChars) {
                return null;
            }
            cleanParts.push({ text: part.text });
        }
        clean.push({ role: turn.role, parts: cleanParts });
    }
    return clean;
}

function isSameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    const rawHost = (TRUST_PROXY ? req.headers['x-forwarded-host'] : null) || req.headers.host;
    if (!rawHost) return false;
    const expectedHost = String(rawHost).split(',')[0].trim();
    try {
        return new URL(origin).host === expectedHost;
    } catch {
        return false;
    }
}

const API_KEY = loadApiKey();
const LOCKED_CONFIG = loadLockedSimConfig();

const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    // Serve simulator HTML
    if ((req.method === 'GET' || req.method === 'HEAD') && (urlPath === '/' || urlPath === '/ccu_simulator.html')) {
        try {
            const html = fs.readFileSync(HTML_PATH, 'utf8');
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-cache',
                ...getSecurityHeaders()
            });
            res.end(req.method === 'HEAD' ? undefined : html);
        } catch {
            sendJson(res, 500, { error: 'Unable to load ccu_simulator.html' });
        }
        return;
    }

    // Health & capability check (never exposes API key)
    if ((req.method === 'GET' || req.method === 'HEAD') && urlPath === '/api/health') {
        const payload = {
            ok: true,
            proxyConfigured: Boolean(API_KEY),
            defaultModel: DEFAULT_MODEL,
            allowedModels: Array.from(ALLOWED_MODELS),
            limits: {
                dailyIpLimit: DAILY_IP_LIMIT,
                dailyGlobalLimit: DAILY_GLOBAL_LIMIT,
                burstPerMinute: RATE_LIMIT_MAX_REQUESTS
            }
        };
        if (req.method === 'HEAD') {
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                ...getSecurityHeaders()
            });
            res.end();
            return;
        }
        sendJson(res, 200, payload);
        return;
    }

    // Locked-down simulation turn proxy
    if (req.method === 'POST' && urlPath === '/api/turn') {
        if (!API_KEY) {
            sendJson(res, 503, {
                error: 'Server GEMINI_API_KEY is not configured. Set it in environment variables or .env.',
                code: 'PROXY_NOT_CONFIGURED'
            });
            return;
        }

        if (!isSameOrigin(req)) {
            sendJson(res, 403, { error: 'Cross-origin requests are not permitted.', code: 'FORBIDDEN_ORIGIN' });
            return;
        }

        try {
            const body = await readJsonBody(req);
            const cleanContents = sanitizeContents(body.contents);
            if (!cleanContents) {
                sendJson(res, 400, { error: 'Invalid simulation conversation payload.', code: 'INVALID_PAYLOAD' });
                return;
            }

            const clientIp = getClientIp(req);
            const quota = checkAndConsumeQuota(clientIp);
            if (!quota.allowed) {
                sendJson(res, 429, {
                    error: quota.error,
                    code: quota.code,
                    resetsAt: quota.resetsAt
                }, { 'X-RateLimit-Remaining': String(quota.remainingIp) });
                return;
            }

            const requestedModel = typeof body.model === 'string' ? body.model.trim() : DEFAULT_MODEL;
            const model = ALLOWED_MODELS.has(requestedModel) ? requestedModel : DEFAULT_MODEL;

            // Server strictly locks systemInstruction, responseMimeType, and responseSchema
            const upstreamPayload = {
                contents: cleanContents,
                systemInstruction: {
                    parts: [{ text: LOCKED_CONFIG.SYSTEM_PROMPT }]
                },
                generationConfig: {
                    responseMimeType: 'application/json',
                    responseSchema: LOCKED_CONFIG.RESPONSE_SCHEMA,
                    temperature: 0.85
                }
            };

            const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
            const upstreamRes = await fetch(upstreamUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': API_KEY
                },
                body: JSON.stringify(upstreamPayload)
            });

            const upstreamText = await upstreamRes.text();
            res.writeHead(upstreamRes.status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-RateLimit-Remaining': String(quota.remainingIp),
                ...getSecurityHeaders()
            });
            res.end(upstreamText);
        } catch (err) {
            sendJson(res, err.statusCode || 500, { error: err.message || 'Proxy error' });
        }
        return;
    }

    sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
    console.log(`CCU Simulator locked proxy listening on http://${HOST}:${PORT} (trustProxy=${TRUST_PROXY})`);
    console.log(`Allowed models: ${Array.from(ALLOWED_MODELS).join(', ')} | Limits: ${RATE_LIMIT_MAX_REQUESTS}/min, ${DAILY_IP_LIMIT}/day/IP, ${DAILY_GLOBAL_LIMIT}/day global`);
    console.log(`GEMINI_API_KEY status: ${API_KEY ? 'CONFIGURED (held server-side only)' : 'MISSING — set GEMINI_API_KEY in .env or environment'}`);
});
