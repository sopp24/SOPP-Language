/* Relais SOPP Language — transmet les requêtes de l'application à l'API Anthropic.
   Variables (Settings > Variables and Secrets) :
     ANTHROPIC_API_KEY  (Secret, obligatoire)  la clé Anthropic, jamais renvoyée au navigateur
     APP_SECRET         (Secret, recommandé)   mot de passe attendu dans l'en-tête X-App-Secret
     ALLOWED_ORIGINS    (Texte, facultatif)    origines autorisées, séparées par des virgules,
                        par exemple "https://moi.github.io,http://localhost:8000".
                        Par défaut : https://sopp24.github.io. "*" autorise toutes les origines. */
const DEFAULT_ORIGINS = ["https://sopp24.github.io"];
const MAX_BODY_BYTES = 1024 * 1024;          // taille maximale d'une requête
const RATE_LIMIT = 60;                       // requêtes par minute et par adresse (par instance du Worker)
const RATE_WINDOW_MS = 60 * 1000;
const hits = new Map();

const BASE_HEADERS = {
  "Access-Control-Allow-Methods": "POST, OPTIONS, GET",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Secret",
  "Access-Control-Expose-Headers": "anthropic-request-id, retry-after",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store",
  "Vary": "Origin",
  "X-Content-Type-Options": "nosniff"
};

function allowedOrigins(env) {
  const raw = typeof env.ALLOWED_ORIGINS === "string" ? env.ALLOWED_ORIGINS : "";
  const list = raw.split(",").map(x => x.trim().replace(/\/+$/, "")).filter(Boolean);
  return list.length ? list : DEFAULT_ORIGINS;
}

// Renvoie les en-têtes CORS pour une origine autorisée, ou null si elle ne l'est pas.
function corsFor(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return { ...BASE_HEADERS };
  const list = allowedOrigins(env);
  if (list.includes("*")) return { ...BASE_HEADERS, "Access-Control-Allow-Origin": "*" };
  if (list.includes(origin)) return { ...BASE_HEADERS, "Access-Control-Allow-Origin": origin };
  return null;
}

function json(cors, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" }
  });
}

// Comparaison en temps constant, pour ne pas révéler le mot de passe par le temps de réponse.
function sameSecret(a, b) {
  const x = new TextEncoder().encode(String(a || ""));
  const y = new TextEncoder().encode(String(b || ""));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

function rateLimited(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "inconnue";
  const t = Date.now();
  const recent = (hits.get(ip) || []).filter(x => t - x < RATE_WINDOW_MS);
  recent.push(t);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.length || t - v[v.length - 1] >= RATE_WINDOW_MS) hits.delete(k);
  }
  return recent.length > RATE_LIMIT;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsFor(request, env);
    if (!cors) return new Response(JSON.stringify({ error: { message: "Origin not allowed." } }), {
      status: 403,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Vary": "Origin" }
    });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method === "GET" && url.pathname === "/health") {
      return new Response("SOPP Language relay is running.", {
        status: 200,
        headers: { ...cors, "Content-Type": "text/plain; charset=utf-8" }
      });
    }
    if (request.method !== "POST") return json(cors, { error: { message: "Method not allowed." } }, 405);

    const contentType = request.headers.get("Content-Type") || "";
    if (!contentType.toLowerCase().includes("application/json")) {
      return json(cors, { error: { message: "Content-Type must be application/json." } }, 415);
    }
    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (contentLength > MAX_BODY_BYTES) return json(cors, { error: { message: "Request body is too large." } }, 413);
    if (!env.ANTHROPIC_API_KEY) return json(cors, { error: { message: "The relay is not configured." } }, 503);
    if (env.APP_SECRET && !sameSecret(request.headers.get("x-app-secret"), env.APP_SECRET)) {
      return json(cors, { error: { message: "Invalid relay secret." } }, 401);
    }
    if (rateLimited(request)) {
      return new Response(JSON.stringify({ error: { message: "Too many requests." } }), {
        status: 429,
        headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Retry-After": "30" }
      });
    }

    // Content-Length peut être absent (transfert par blocs) : on vérifie aussi la taille réelle.
    let raw;
    try { raw = await request.text(); }
    catch { return json(cors, { error: { message: "Invalid request body." } }, 400); }
    if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
      return json(cors, { error: { message: "Request body is too large." } }, 413);
    }
    let input;
    try { input = JSON.parse(raw); }
    catch { return json(cors, { error: { message: "Invalid JSON request body." } }, 400); }
    if (!input || typeof input.model !== "string" || !/^claude-[A-Za-z0-9._-]{1,80}$/.test(input.model)) {
      return json(cors, { error: { message: "A valid Claude model is required." } }, 400);
    }
    if (!Array.isArray(input.messages) || input.messages.length < 1 || input.messages.length > 100) {
      return json(cors, { error: { message: "A valid messages array is required." } }, 400);
    }
    for (const m of input.messages) {
      if (!m || (m.role !== "user" && m.role !== "assistant") || (typeof m.content !== "string" && !Array.isArray(m.content))) {
        return json(cors, { error: { message: "Each message needs a role and a content." } }, 400);
      }
    }
    const maxTokens = Number(input.max_tokens || 900);
    if (!Number.isFinite(maxTokens) || maxTokens < 1 || maxTokens > 8192) {
      return json(cors, { error: { message: "max_tokens must be between 1 and 8192." } }, 400);
    }

    const payload = {
      model: input.model,
      max_tokens: Math.floor(maxTokens),
      stream: input.stream === true,
      messages: input.messages
    };
    if (typeof input.system === "string" || Array.isArray(input.system)) payload.system = input.system;

    let upstream;
    try {
      upstream = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01"
        },
        body: JSON.stringify(payload)
      });
    } catch {
      return json(cors, { error: { message: "Could not reach Anthropic." } }, 502);
    }

    const headers = new Headers(cors);
    for (const name of [
      "content-type",
      "anthropic-request-id",
      "retry-after",
      "anthropic-ratelimit-requests-limit",
      "anthropic-ratelimit-requests-remaining",
      "anthropic-ratelimit-tokens-limit",
      "anthropic-ratelimit-tokens-remaining"
    ]) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  }
};
