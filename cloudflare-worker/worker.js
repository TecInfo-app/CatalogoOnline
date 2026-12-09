// Cloudflare Worker Backend Proxy for Vitrine Pay (Multi-Store Asaas + AbacatePay)
// Stores per-store secret API keys securely in Cloudflare KV (STORE_SECRETS_KV),
// with optional fallback to global Worker Secrets (ASAAS_API_KEY_PRODUCTION, ASAAS_API_KEY_SANDBOX, ABACATEPAY_API_KEY).
// Never exposes keys to the frontend and never forwards browser headers (Referer, Origin, Cookie, etc.) upstream.

const FIREBASE_PROJECT_ID_DEFAULT = "catalogoonline-b4c73";
const GOOGLE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

let cachedJwks = null;
let cachedJwksExpiry = 0;

// -------------------- CORS HELPERS --------------------

function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.origin === "https://tecinfo-app.github.io") return true;
    if (parsed.origin === "http://localhost:3000" || parsed.origin === "http://127.0.0.1:3000") return true;
    if (parsed.protocol === "https:" && parsed.hostname.endsWith(".run.app")) return true;

    if (env.ALLOWED_ORIGINS) {
      const customList = env.ALLOWED_ORIGINS.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (customList.includes(parsed.origin)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function buildCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Seller-Token",
    "Vary": "Origin",
  };
  if (origin && isAllowedOrigin(origin, env)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(request, env, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...buildCorsHeaders(request, env),
    },
  });
}

// -------------------- CRYPTO / JWT HELPERS --------------------

function base64UrlToUint8Array(base64Url) {
  const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64UrlJson(segment) {
  const bytes = base64UrlToUint8Array(segment);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

async function getGoogleJwks() {
  const now = Date.now();
  if (cachedJwks && now < cachedJwksExpiry) {
    return cachedJwks;
  }
  const res = await fetch(GOOGLE_JWKS_URL, { method: "GET" });
  if (!res.ok) {
    throw new Error("Falha ao buscar chaves públicas do Firebase Auth.");
  }
  const cacheControl = res.headers.get("cache-control") || "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) * 1000 : 3600 * 1000;
  const data = await res.json();
  cachedJwks = data.keys || [];
  cachedJwksExpiry = now + ttlMs;
  return cachedJwks;
}

function isOwnerEmailAllowed(email, env) {
  if (!env.ALLOWED_OWNER_EMAILS) return true;
  const allowed = env.ALLOWED_OWNER_EMAILS.split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  return allowed.includes(email.trim().toLowerCase());
}

async function verifyFirebaseIdToken(token, env) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Token inválido.");
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Algoritmo de token não suportado.");
  }

  const projectId = env.FIREBASE_PROJECT_ID || FIREBASE_PROJECT_ID_DEFAULT;
  const nowSec = Math.floor(Date.now() / 1000);

  if (!payload.exp || payload.exp <= nowSec) {
    throw new Error("Sessão expirada. Faça login novamente.");
  }
  if (!payload.iat || payload.iat > nowSec + 300) {
    throw new Error("Token com horário inválido.");
  }
  if (payload.aud !== projectId) {
    throw new Error("Projeto Firebase inválido.");
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error("Emissor de token inválido.");
  }
  if (!payload.sub || !payload.email) {
    throw new Error("Token sem identificação de e-mail.");
  }

  const keys = await getGoogleJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    throw new Error("Chave de assinatura não encontrada.");
  }

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );

  const signedBytes = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sigBytes = base64UrlToUint8Array(sigB64);
  const isValid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigBytes, signedBytes);

  if (!isValid) {
    throw new Error("Assinatura do token Firebase inválida.");
  }

  const tokenEmail = String(payload.email).trim().toLowerCase();
  if (!isOwnerEmailAllowed(tokenEmail, env)) {
    throw new Error("Usuário não autorizado a operar esta integração.");
  }

  return {
    type: "owner",
    email: tokenEmail,
    role: "Administrador",
    permissions: { permitirAlterarPedidoGerado: true },
  };
}

async function getSigningSecretMaterial(env) {
  const envSecret =
    env.WORKER_SESSION_SECRET ||
    env.ASAAS_API_KEY_PRODUCTION ||
    env.ASAAS_API_KEY_SANDBOX ||
    env.ASAAS_API_KEY ||
    env.ABACATEPAY_API_KEY ||
    "";
  if (envSecret) return envSecret;

  // Check if any per-store ASAAS_PROD_* or ASAAS_SANDBOX_* secret is configured
  for (const key of Object.keys(env)) {
    if ((key.startsWith("ASAAS_PROD_") || key.startsWith("ASAAS_SANDBOX_")) && env[key]) {
      return String(env[key]);
    }
  }

  // Multi-store KV mode without global env keys: lazily generate & persist a server-only random HMAC key
  if (env.STORE_SECRETS_KV) {
    let kvSecret = await env.STORE_SECRETS_KV.get("__internal_hmac_secret__");
    if (!kvSecret) {
      const randBytes = new Uint8Array(32);
      crypto.getRandomValues(randBytes);
      kvSecret = uint8ArrayToBase64Url(randBytes);
      await env.STORE_SECRETS_KV.put("__internal_hmac_secret__", kvSecret);
    }
    return kvSecret;
  }

  return "";
}

async function importHmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function signSellerToken(payload, env) {
  const secret = await getSigningSecretMaterial(env);
  if (!secret) {
    throw new Error("Chaves secretas do Worker não configuradas.");
  }
  const headerB64 = uint8ArrayToBase64Url(
    new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "VITRINE_SELLER" }))
  );
  const payloadB64 = uint8ArrayToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sigBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${headerB64}.${payloadB64}`)
  );
  const sigB64 = uint8ArrayToBase64Url(new Uint8Array(sigBuffer));
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

async function verifySellerToken(token, env) {
  const secret = await getSigningSecretMaterial(env);
  if (!secret) {
    throw new Error("Chaves secretas do Worker não configuradas.");
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Token de vendedor inválido.");
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const key = await importHmacKey(secret);
  const isValid = await crypto.subtle.verify(
    "HMAC",
    key,
    base64UrlToUint8Array(sigB64),
    new TextEncoder().encode(`${headerB64}.${payloadB64}`)
  );
  if (!isValid) {
    throw new Error("Assinatura de sessão de vendedor inválida.");
  }
  const payload = decodeBase64UrlJson(payloadB64);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp <= nowSec) {
    throw new Error("Sessão de vendedor expirada.");
  }
  if (!payload.ownerEmail || !isOwnerEmailAllowed(payload.ownerEmail, env)) {
    throw new Error("Estabelecimento não autorizado.");
  }
  return {
    type: "seller",
    email: payload.ownerEmail,
    sellerId: payload.sellerId,
    role: payload.role,
    permissions: payload.permissions || {},
  };
}

async function authenticateAdminOrSeller(request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    const idToken = authHeader.slice(7).trim();
    if (idToken) {
      return await verifyFirebaseIdToken(idToken, env);
    }
  }

  const sellerToken = request.headers.get("X-Seller-Token") || "";
  if (sellerToken.trim()) {
    return await verifySellerToken(sellerToken.trim(), env);
  }

  throw new Error("Autenticação necessária. Faça login novamente.");
}

async function authenticateOwnerOnly(request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    throw new Error("Apenas a conta administradora da loja pode gerenciar chaves de API.");
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken) {
    throw new Error("Autenticação inválida.");
  }
  return await verifyFirebaseIdToken(idToken, env);
}

// -------------------- PER-STORE SECRETS (CLOUDFLARE KV) --------------------

function normalizeStoreEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function getStoreSecretSuffix(email) {
  return normalizeStoreEmail(email)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function getExpectedAsaasSecretName(storeEmail, asaasEnv) {
  const suffix = getStoreSecretSuffix(storeEmail);
  const prefix = asaasEnv === "production" ? "ASAAS_PROD_" : "ASAAS_SANDBOX_";
  return suffix ? `${prefix}${suffix}` : asaasEnv === "production" ? "ASAAS_API_KEY_PRODUCTION" : "ASAAS_API_KEY_SANDBOX";
}

function getKeyHint(key) {
  if (!key || typeof key !== "string") return "";
  const trimmed = key.trim();
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

async function getStoreSecretsRecord(storeEmail, env) {
  const norm = normalizeStoreEmail(storeEmail);
  if (!norm || !env.STORE_SECRETS_KV) {
    return {};
  }
  try {
    const raw = await env.STORE_SECRETS_KV.get(`store_secrets:${norm}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function saveStoreSecretsRecord(storeEmail, record, env) {
  if (!env.STORE_SECRETS_KV) {
    throw new Error(
      "Cloudflare KV (STORE_SECRETS_KV) não configurado neste Worker. Crie e vincule o KV Namespace STORE_SECRETS_KV nas configurações do Worker."
    );
  }
  const norm = normalizeStoreEmail(storeEmail);
  await env.STORE_SECRETS_KV.put(`store_secrets:${norm}`, JSON.stringify(record));
}

async function getStoreAsaasConfig(storeEmail, asaasEnv, env) {
  const storeSecrets = await getStoreSecretsRecord(storeEmail, env);
  const suffix = getStoreSecretSuffix(storeEmail);

  if (asaasEnv === "production") {
    const perStoreEnvKey = suffix ? env[`ASAAS_PROD_${suffix}`] || env[`ASAAS_API_KEY_PRODUCTION_${suffix}`] : "";
    const apiKey =
      perStoreEnvKey ||
      storeSecrets.asaasProductionKey ||
      env.ASAAS_API_KEY_PRODUCTION ||
      env.ASAAS_API_KEY ||
      "";
    return {
      apiKey: String(apiKey || "").trim(),
      baseUrl: "https://www.asaas.com/api/v3",
      envName: "production",
      secretSource: perStoreEnvKey ? "store_secret" : storeSecrets.asaasProductionKey ? "kv" : apiKey ? "global" : "none",
    };
  }
  if (asaasEnv === "sandbox") {
    const perStoreEnvKey = suffix ? env[`ASAAS_SANDBOX_${suffix}`] || env[`ASAAS_API_KEY_SANDBOX_${suffix}`] : "";
    const apiKey =
      perStoreEnvKey ||
      storeSecrets.asaasSandboxKey ||
      env.ASAAS_API_KEY_SANDBOX ||
      env.ASAAS_API_KEY ||
      "";
    return {
      apiKey: String(apiKey || "").trim(),
      baseUrl: "https://sandbox.asaas.com/api/v3",
      envName: "sandbox",
      secretSource: perStoreEnvKey ? "store_secret" : storeSecrets.asaasSandboxKey ? "kv" : apiKey ? "global" : "none",
    };
  }
  return null;
}

async function getStoreAbacateKey(storeEmail, env) {
  const storeSecrets = await getStoreSecretsRecord(storeEmail, env);
  return String(storeSecrets.abacatePayKey || env.ABACATEPAY_API_KEY || "").trim();
}

// -------------------- FIRESTORE REST HELPERS --------------------

async function fetchFirestoreKeyJson(storeEmail, keyName, env) {
  const cleanEmail = normalizeStoreEmail(storeEmail);
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error("E-mail do estabelecimento inválido.");
  }
  const projectId = env.FIREBASE_PROJECT_ID || FIREBASE_PROJECT_ID_DEFAULT;
  const baseDocUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/users/${encodeURIComponent(
    cleanEmail
  )}/data`;

  const res = await fetch(`${baseDocUrl}/${encodeURIComponent(keyName)}`, { method: "GET" });
  if (!res.ok) {
    return null;
  }
  const doc = await res.json();
  const fields = doc.fields || {};

  let rawStr = "";
  if (fields.isChunked && fields.isChunked.booleanValue) {
    const numChunks = parseInt(fields.numChunks?.integerValue || "0", 10);
    for (let i = 0; i < numChunks; i++) {
      const chunkRes = await fetch(`${baseDocUrl}/${encodeURIComponent(`${keyName}_chunk_${i}`)}`, {
        method: "GET",
      });
      if (chunkRes.ok) {
        const chunkDoc = await chunkRes.json();
        rawStr += chunkDoc.fields?.chunk?.stringValue || "";
      }
    }
  } else if (fields.valueStr?.stringValue !== undefined) {
    rawStr = fields.valueStr.stringValue;
  }

  if (!rawStr) return null;
  return JSON.parse(rawStr);
}

// -------------------- ASAAS UPSTREAM HELPERS --------------------

async function asaasFetch(config, path, options = {}) {
  const headers = new Headers();
  headers.set("access_token", config.apiKey);
  headers.set("Accept", "application/json");
  headers.set("User-Agent", "VitrinePay-Backend/1.0");
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }

  return fetch(`${config.baseUrl}${path}`, {
    method: options.method || "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    redirect: "follow",
  });
}

function getInstallmentDate(startDateStr, index, frequency) {
  const baseDate = new Date(`${startDateStr}T12:00:00Z`);
  if (frequency === "semanal") {
    baseDate.setUTCDate(baseDate.getUTCDate() + index * 7);
  } else if (frequency === "quinzenal") {
    baseDate.setUTCDate(baseDate.getUTCDate() + index * 14);
  } else {
    baseDate.setUTCMonth(baseDate.getUTCMonth() + index);
  }
  return baseDate.toISOString().split("T")[0];
}

function digitsOnly(val) {
  return String(val || "").replace(/\D/g, "");
}

function sanitizeInvoice(p) {
  return {
    id: p.id,
    status: p.status,
    value: p.value,
    dueDate: p.dueDate,
    invoiceUrl: p.invoiceUrl || p.bankSlipUrl || null,
    bankSlipUrl: p.bankSlipUrl || p.invoiceUrl || null,
    description: p.description || "",
    installment: p.installment || null,
    installmentNumber: p.installmentNumber || null,
    billingType: p.billingType || "BOLETO",
  };
}

// -------------------- ROUTE HANDLERS --------------------

async function handleGetStoreSecretsStatus(request, env) {
  let owner;
  try {
    owner = await authenticateOwnerOnly(request, env);
  } catch (err) {
    return jsonResponse(request, env, 401, { error: err.message });
  }

  const prodConfig = await getStoreAsaasConfig(owner.email, "production", env);
  const sandboxConfig = await getStoreAsaasConfig(owner.email, "sandbox", env);
  const abacateKey = await getStoreAbacateKey(owner.email, env);

  const prodKey = prodConfig?.apiKey || "";
  const sandboxKey = sandboxConfig?.apiKey || "";

  return jsonResponse(request, env, 200, {
    kvConfigured: Boolean(env.STORE_SECRETS_KV),
    expectedAsaasProductionSecret: getExpectedAsaasSecretName(owner.email, "production"),
    expectedAsaasSandboxSecret: getExpectedAsaasSecretName(owner.email, "sandbox"),
    asaasProductionConfigured: Boolean(prodKey),
    asaasProductionHint: getKeyHint(prodKey),
    asaasProductionSource: prodConfig?.secretSource || "none",
    asaasSandboxConfigured: Boolean(sandboxKey),
    asaasSandboxHint: getKeyHint(sandboxKey),
    asaasSandboxSource: sandboxConfig?.secretSource || "none",
    abacatePayConfigured: Boolean(abacateKey),
    abacatePayHint: getKeyHint(abacateKey),
  });
}

async function handleSaveStoreSecrets(request, env) {
  let owner;
  try {
    owner = await authenticateOwnerOnly(request, env);
  } catch (err) {
    return jsonResponse(request, env, 401, { error: err.message });
  }

  if (!env.STORE_SECRETS_KV) {
    return jsonResponse(request, env, 503, {
      error:
        "Armazenamento KV (STORE_SECRETS_KV) ainda não está vinculado no Cloudflare Worker. Vincule o KV Namespace STORE_SECRETS_KV no painel da Cloudflare.",
    });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return jsonResponse(request, env, 400, { error: "Dados inválidos." });
  }

  const current = await getStoreSecretsRecord(owner.email, env);
  const updated = { ...current, updatedAt: new Date().toISOString() };

  if (body.clearAsaasProduction) {
    delete updated.asaasProductionKey;
  } else if (typeof body.asaasProductionKey === "string" && body.asaasProductionKey.trim()) {
    updated.asaasProductionKey = body.asaasProductionKey.trim();
  }

  if (body.clearAsaasSandbox) {
    delete updated.asaasSandboxKey;
  } else if (typeof body.asaasSandboxKey === "string" && body.asaasSandboxKey.trim()) {
    updated.asaasSandboxKey = body.asaasSandboxKey.trim();
  }

  if (body.clearAbacatePay) {
    delete updated.abacatePayKey;
  } else if (typeof body.abacatePayKey === "string" && body.abacatePayKey.trim()) {
    updated.abacatePayKey = body.abacatePayKey.trim();
  }

  await saveStoreSecretsRecord(owner.email, updated, env);

  const prodKey = updated.asaasProductionKey || env.ASAAS_API_KEY_PRODUCTION || env.ASAAS_API_KEY || "";
  const sandboxKey = updated.asaasSandboxKey || env.ASAAS_API_KEY_SANDBOX || env.ASAAS_API_KEY || "";
  const abacateKey = updated.abacatePayKey || env.ABACATEPAY_API_KEY || "";

  return jsonResponse(request, env, 200, {
    ok: true,
    kvConfigured: true,
    asaasProductionConfigured: Boolean(prodKey),
    asaasProductionHint: getKeyHint(prodKey),
    asaasSandboxConfigured: Boolean(sandboxKey),
    asaasSandboxHint: getKeyHint(sandboxKey),
    abacatePayConfigured: Boolean(abacateKey),
    abacatePayHint: getKeyHint(abacateKey),
  });
}

async function handleSellerSession(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || !body.ownerEmail || !body.sellerId || !body.email || !body.phone) {
    return jsonResponse(request, env, 400, { error: "Dados de vendedor incompletos." });
  }

  const ownerEmail = normalizeStoreEmail(body.ownerEmail);
  if (!isOwnerEmailAllowed(ownerEmail, env)) {
    return jsonResponse(request, env, 403, { error: "Estabelecimento não autorizado." });
  }

  const sellers = await fetchFirestoreKeyJson(ownerEmail, "sellers", env);
  if (!Array.isArray(sellers)) {
    return jsonResponse(request, env, 401, { error: "Lista de vendedores não encontrada." });
  }

  const inputEmail = String(body.email).trim().toLowerCase();
  const inputPhone = digitsOnly(body.phone);
  const matched = sellers.find((s) => {
    if (!s || s.id !== body.sellerId) return false;
    const sellerEmail = String(s.email || "").trim().toLowerCase();
    const sellerPhone = digitsOnly(s.phone);
    return sellerEmail === inputEmail && sellerPhone && sellerPhone === inputPhone;
  });

  if (!matched) {
    return jsonResponse(request, env, 401, { error: "Credenciais de vendedor inválidas." });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const token = await signSellerToken(
    {
      ownerEmail,
      sellerId: matched.id,
      role: matched.role,
      permissions: matched.permissions || {},
      iat: nowSec,
      exp: nowSec + 12 * 3600,
    },
    env
  );

  return jsonResponse(request, env, 200, { token, expiresIn: 12 * 3600 });
}

async function handleAsaasHealth(request, env, asaasEnv) {
  let caller;
  try {
    caller = await authenticateAdminOrSeller(request, env);
  } catch (err) {
    return jsonResponse(request, env, 401, { error: err.message });
  }

  const config = await getStoreAsaasConfig(caller.email, asaasEnv, env);
  if (!config || !config.apiKey) {
    const expectedSecret = getExpectedAsaasSecretName(caller.email, asaasEnv);
    return jsonResponse(request, env, 503, {
      error: `Nenhuma chave Asaas (${asaasEnv === "production" ? "Produção" : "Sandbox"}) encontrada para esta loja. Crie o Secret "${expectedSecret}" nas variáveis do Cloudflare Worker.`,
    });
  }

  const res = await asaasFetch(config, "/customers?limit=1", { method: "GET" });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const detail = errBody?.errors?.[0]?.description || `Erro HTTP ${res.status} na API do Asaas`;
    return jsonResponse(request, env, res.status, { error: detail });
  }

  return jsonResponse(request, env, 200, {
    ok: true,
    environment: config.envName,
    secretSource: config.secretSource,
  });
}

async function handleAsaasCreateCharges(request, env, asaasEnv) {
  let caller;
  try {
    caller = await authenticateAdminOrSeller(request, env);
  } catch (err) {
    return jsonResponse(request, env, 401, { error: err.message });
  }

  const config = await getStoreAsaasConfig(caller.email, asaasEnv, env);
  if (!config || !config.apiKey) {
    const expectedSecret = getExpectedAsaasSecretName(caller.email, asaasEnv);
    return jsonResponse(request, env, 503, {
      error: `Nenhuma chave Asaas (${asaasEnv === "production" ? "Produção" : "Sandbox"}) encontrada para esta loja. Crie o Secret "${expectedSecret}" no Cloudflare Worker.`,
    });
  }

  const body = await request.json().catch(() => null);
  if (!body || !body.client || !body.client.name) {
    return jsonResponse(request, env, 400, { error: "Dados do cliente inválidos." });
  }

  const valueToBill = Number(body.value);
  if (!Number.isFinite(valueToBill) || valueToBill <= 0) {
    return jsonResponse(request, env, 400, { error: "Valor da cobrança inválido." });
  }

  const dueDate = String(body.dueDate || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    return jsonResponse(request, env, 400, { error: "Data de vencimento inválida (use AAAA-MM-DD)." });
  }

  const installments = Math.max(1, Math.min(60, parseInt(body.installments || "1", 10) || 1));
  const billingFrequency = ["semanal", "quinzenal", "mensal"].includes(body.billingFrequency)
    ? body.billingFrequency
    : "mensal";
  const orderNumber = String(body.orderNumber || "Auto").slice(0, 64);

  const cleanCpfCnpj = digitsOnly(body.client.cpfCnpj);
  let customerId = "";

  if (cleanCpfCnpj) {
    const searchRes = await asaasFetch(config, `/customers?cpfCnpj=${encodeURIComponent(cleanCpfCnpj)}`, {
      method: "GET",
    });
    if (searchRes.ok) {
      const searchData = await searchRes.json();
      if (Array.isArray(searchData.data) && searchData.data.length > 0) {
        customerId = searchData.data[0].id;
      }
    }
  }

  if (!customerId) {
    const rawName = String(body.client.name).trim();
    const fallbackLocalPart =
      rawName
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "") || "cliente";
    const safeEmail = body.client.email ? String(body.client.email).trim() : `${fallbackLocalPart}@exemplo.com`;

    const createCustRes = await asaasFetch(config, "/customers", {
      method: "POST",
      body: {
        name: rawName,
        cpfCnpj: cleanCpfCnpj || undefined,
        email: safeEmail,
        phone: body.client.phone ? String(body.client.phone) : undefined,
      },
    });

    if (!createCustRes.ok) {
      const custErr = await createCustRes.json().catch(() => ({}));
      const msg =
        custErr?.errors?.[0]?.description ||
        "Falha ao criar cliente no Asaas. Verifique se o CPF/CNPJ está correto.";
      return jsonResponse(request, env, 400, { error: msg });
    }
    const custData = await createCustRes.json();
    customerId = custData.id;
  }

  let payData = {};
  if (installments > 1) {
    if (billingFrequency === "mensal") {
      const createPayRes = await asaasFetch(config, "/payments", {
        method: "POST",
        body: {
          customer: customerId,
          billingType: "BOLETO",
          dueDate,
          description: `Pedido #${orderNumber}`,
          externalReference: orderNumber,
          installmentCount: installments,
          totalValue: valueToBill,
        },
      });
      if (!createPayRes.ok) {
        const errorData = await createPayRes.json().catch(() => ({}));
        return jsonResponse(request, env, 400, {
          error: errorData?.errors?.[0]?.description || "Erro ao gerar cobrança parcelada no Asaas.",
        });
      }
      payData = await createPayRes.json();
    } else {
      const paymentIds = [];
      let invoiceUrl = "";
      for (let i = 0; i < installments; i++) {
        const installmentDueDate = getInstallmentDate(dueDate, i, billingFrequency);
        const createPayRes = await asaasFetch(config, "/payments", {
          method: "POST",
          body: {
            customer: customerId,
            billingType: "BOLETO",
            dueDate: installmentDueDate,
            value: parseFloat((valueToBill / installments).toFixed(2)),
            description: `Pedido #${orderNumber} (Parcela ${i + 1}/${installments})`,
            externalReference: `${orderNumber}_${i + 1}`,
          },
        });
        if (!createPayRes.ok) {
          const errorData = await createPayRes.json().catch(() => ({}));
          return jsonResponse(request, env, 400, {
            error:
              errorData?.errors?.[0]?.description || `Erro ao gerar parcela ${i + 1} no Asaas.`,
          });
        }
        const itemPayData = await createPayRes.json();
        paymentIds.push(itemPayData.id);
        if (i === 0) {
          invoiceUrl = itemPayData.invoiceUrl || itemPayData.bankSlipUrl || "";
        }
      }
      payData = {
        id: paymentIds[0],
        paymentIds,
        invoiceUrl,
      };
    }
  } else {
    const createPayRes = await asaasFetch(config, "/payments", {
      method: "POST",
      body: {
        customer: customerId,
        billingType: "BOLETO",
        dueDate,
        description: `Pedido #${orderNumber}`,
        externalReference: orderNumber,
        value: valueToBill,
      },
    });
    if (!createPayRes.ok) {
      const errorData = await createPayRes.json().catch(() => ({}));
      return jsonResponse(request, env, 400, {
        error: errorData?.errors?.[0]?.description || "Erro ao gerar cobrança no Asaas.",
      });
    }
    payData = await createPayRes.json();
  }

  const allPaymentIds = Array.isArray(payData.paymentIds)
    ? payData.paymentIds
    : payData.id
    ? [payData.id]
    : [];

  return jsonResponse(request, env, 200, {
    asaasPaymentId: payData.installment || payData.id || "",
    asaasInstallmentId: payData.installment || undefined,
    asaasPaymentIds: allPaymentIds.length > 0 ? allPaymentIds : undefined,
    asaasUrl: payData.invoiceUrl || payData.bankSlipUrl || "",
    asaasStatus: "PENDING",
  });
}

async function handleAsaasCancelOrderBilling(request, env, asaasEnv) {
  let caller;
  try {
    caller = await authenticateAdminOrSeller(request, env);
  } catch (err) {
    return jsonResponse(request, env, 401, { error: err.message });
  }

  if (
    caller.type === "seller" &&
    caller.role !== "Administrador" &&
    !caller.permissions?.permitirAlterarPedidoGerado
  ) {
    return jsonResponse(request, env, 403, { error: "Sem permissão para cancelar cobranças." });
  }

  const config = await getStoreAsaasConfig(caller.email, asaasEnv, env);
  if (!config || !config.apiKey) {
    const expectedSecret = getExpectedAsaasSecretName(caller.email, asaasEnv);
    return jsonResponse(request, env, 503, {
      error: `Nenhuma chave Asaas (${asaasEnv === "production" ? "Produção" : "Sandbox"}) encontrada para esta loja. Crie o Secret "${expectedSecret}" no Cloudflare Worker.`,
    });
  }

  const body = await request.json().catch(() => ({}));
  const orderNumber = body.orderNumber ? String(body.orderNumber) : "";
  const clientCnpj = digitsOnly(body.clientCnpj);
  const asaasPaymentId = body.asaasPaymentId ? String(body.asaasPaymentId) : "";
  const asaasInstallmentId = body.asaasInstallmentId ? String(body.asaasInstallmentId) : "";
  const asaasPaymentIds = Array.isArray(body.asaasPaymentIds) ? body.asaasPaymentIds.map(String) : [];

  const installmentIdsToDelete = new Set();
  const paymentIdsToDelete = new Set();
  let discoveredCustomerId = "";

  if (asaasInstallmentId && !asaasInstallmentId.startsWith("sim_")) {
    installmentIdsToDelete.add(asaasInstallmentId);
  }

  for (const id of asaasPaymentIds) {
    if (id && !id.startsWith("sim_")) {
      if (id.startsWith("ins_")) {
        installmentIdsToDelete.add(id);
      } else {
        paymentIdsToDelete.add(id);
      }
    }
  }

  if (asaasPaymentId && !asaasPaymentId.startsWith("sim_")) {
    if (asaasPaymentId.startsWith("ins_")) {
      installmentIdsToDelete.add(asaasPaymentId);
    } else if (asaasPaymentId.startsWith("pay_")) {
      paymentIdsToDelete.add(asaasPaymentId);
      try {
        const getRes = await asaasFetch(config, `/payments/${encodeURIComponent(asaasPaymentId)}`, {
          method: "GET",
        });
        if (getRes.ok) {
          const payDetails = await getRes.json();
          if (payDetails.installment) installmentIdsToDelete.add(payDetails.installment);
          if (payDetails.customer) discoveredCustomerId = payDetails.customer;
        }
      } catch {
        // Ignore inspect failure
      }
    } else {
      installmentIdsToDelete.add(asaasPaymentId);
      paymentIdsToDelete.add(asaasPaymentId);
    }
  }

  if (orderNumber) {
    try {
      const refRes = await asaasFetch(
        config,
        `/payments?externalReference=${encodeURIComponent(orderNumber)}&limit=100`,
        { method: "GET" }
      );
      if (refRes.ok) {
        const refData = await refRes.json();
        if (Array.isArray(refData.data)) {
          for (const p of refData.data) {
            if (p.status === "PENDING" || p.status === "OVERDUE") {
              if (p.installment) installmentIdsToDelete.add(p.installment);
              paymentIdsToDelete.add(p.id);
            }
            if (p.customer && !discoveredCustomerId) {
              discoveredCustomerId = p.customer;
            }
          }
        }
      }
    } catch {
      // Ignore query failure
    }
  }

  if (!discoveredCustomerId && clientCnpj) {
    try {
      const custRes = await asaasFetch(config, `/customers?cpfCnpj=${encodeURIComponent(clientCnpj)}`, {
        method: "GET",
      });
      if (custRes.ok) {
        const custData = await custRes.json();
        if (Array.isArray(custData.data) && custData.data.length > 0) {
          discoveredCustomerId = custData.data[0].id;
        }
      }
    } catch {
      // Ignore lookup failure
    }
  }

  if (discoveredCustomerId && orderNumber) {
    try {
      const custPaysRes = await asaasFetch(
        config,
        `/payments?customer=${encodeURIComponent(discoveredCustomerId)}&limit=100`,
        { method: "GET" }
      );
      if (custPaysRes.ok) {
        const custPaysData = await custPaysRes.json();
        if (Array.isArray(custPaysData.data)) {
          for (const p of custPaysData.data) {
            if (p.deleted) continue;
            const isThisOrder =
              p.externalReference === orderNumber ||
              (typeof p.externalReference === "string" && p.externalReference.startsWith(`${orderNumber}_`)) ||
              (typeof p.description === "string" && p.description.includes(`Pedido #${orderNumber}`));
            if (isThisOrder && (p.status === "PENDING" || p.status === "OVERDUE")) {
              if (p.installment) installmentIdsToDelete.add(p.installment);
              paymentIdsToDelete.add(p.id);
            }
          }
        }
      }
    } catch {
      // Ignore customer payments query failure
    }
  }

  if (installmentIdsToDelete.size === 0 && paymentIdsToDelete.size === 0) {
    return jsonResponse(request, env, 200, { ok: true, deletedCount: 0 });
  }

  let deletedCount = 0;
  const errors = [];

  for (const instId of installmentIdsToDelete) {
    const delInstRes = await asaasFetch(config, `/installments/${encodeURIComponent(instId)}`, {
      method: "DELETE",
    });
    if (delInstRes.ok) {
      deletedCount++;
    } else if (delInstRes.status !== 404) {
      let fallbackDeleted = false;
      try {
        const instPaysRes = await asaasFetch(
          config,
          `/payments?installment=${encodeURIComponent(instId)}&limit=100`,
          { method: "GET" }
        );
        if (instPaysRes.ok) {
          const instPaysData = await instPaysRes.json();
          if (Array.isArray(instPaysData.data)) {
            for (const p of instPaysData.data) {
              if (!p.deleted && (p.status === "PENDING" || p.status === "OVERDUE")) {
                const delPay = await asaasFetch(config, `/payments/${encodeURIComponent(p.id)}`, {
                  method: "DELETE",
                });
                if (delPay.ok) {
                  deletedCount++;
                  fallbackDeleted = true;
                }
              }
            }
          }
        }
      } catch {
        // Ignore fallback failure
      }
      if (!fallbackDeleted) {
        const errBody = await delInstRes.json().catch(() => ({}));
        errors.push(
          errBody?.errors?.[0]?.description ||
            `Erro HTTP ${delInstRes.status} ao remover parcelamento ${instId}`
        );
      }
    }
  }

  for (const payId of paymentIdsToDelete) {
    try {
      const checkRes = await asaasFetch(config, `/payments/${encodeURIComponent(payId)}`, {
        method: "GET",
      });
      if (checkRes.status === 404) continue;
      if (checkRes.ok) {
        const payObj = await checkRes.json();
        if (payObj.deleted || (payObj.status !== "PENDING" && payObj.status !== "OVERDUE")) {
          continue;
        }
      }
    } catch {
      // Proceed to delete attempt
    }

    const delPayRes = await asaasFetch(config, `/payments/${encodeURIComponent(payId)}`, {
      method: "DELETE",
    });
    if (delPayRes.ok) {
      deletedCount++;
    } else if (delPayRes.status !== 404) {
      const errBody = await delPayRes.json().catch(() => ({}));
      errors.push(
        errBody?.errors?.[0]?.description || `Erro HTTP ${delPayRes.status} ao remover cobrança ${payId}`
      );
    }
  }

  if (errors.length > 0 && deletedCount === 0) {
    return jsonResponse(request, env, 502, { ok: false, error: errors[0] });
  }

  return jsonResponse(request, env, 200, { ok: true, deletedCount });
}

async function resolveVerifiedPortalClientAndAsaasCustomer(body, asaasEnv, env) {
  if (!body || !body.storeEmail || !body.clientId) {
    throw new Error("Identificação do cliente inválida.");
  }

  const storeEmail = normalizeStoreEmail(body.storeEmail);
  if (!isOwnerEmailAllowed(storeEmail, env)) {
    throw new Error("Estabelecimento não autorizado.");
  }

  const config = await getStoreAsaasConfig(storeEmail, asaasEnv, env);
  if (!config || !config.apiKey) {
    return { config: null, matchedClient: null, asaasCustomerId: "" };
  }

  const clients = await fetchFirestoreKeyJson(storeEmail, "clients", env);
  if (!Array.isArray(clients)) {
    throw new Error("Cadastro de clientes não encontrado.");
  }

  const inputPhone = digitsOnly(body.clientPhone);
  const inputCnpj = digitsOnly(body.clientCnpj);

  const matchedClient = clients.find((c) => {
    if (!c || c.id !== body.clientId) return false;
    const storedPhones = Array.isArray(c.phones) ? c.phones.map(digitsOnly) : [];
    const storedCnpj = digitsOnly(c.cnpj);
    const phoneMatch = inputPhone.length >= 8 && storedPhones.includes(inputPhone);
    const cnpjMatch = inputCnpj.length >= 11 && storedCnpj && storedCnpj === inputCnpj;
    return phoneMatch || cnpjMatch;
  });

  if (!matchedClient) {
    throw new Error("Cliente não verificado para este estabelecimento.");
  }

  let asaasCustomerId = "";
  const cleanCpfCnpj = digitsOnly(matchedClient.cnpj);

  if (cleanCpfCnpj) {
    const searchRes = await asaasFetch(config, `/customers?cpfCnpj=${encodeURIComponent(cleanCpfCnpj)}`, {
      method: "GET",
    });
    if (searchRes.ok) {
      const searchData = await searchRes.json();
      if (Array.isArray(searchData.data) && searchData.data.length > 0) {
        asaasCustomerId = searchData.data[0].id;
      }
    }
  }

  if (!asaasCustomerId && matchedClient.name) {
    const searchRes = await asaasFetch(
      config,
      `/customers?name=${encodeURIComponent(matchedClient.name)}`,
      { method: "GET" }
    );
    if (searchRes.ok) {
      const searchData = await searchRes.json();
      if (Array.isArray(searchData.data) && searchData.data.length > 0) {
        asaasCustomerId = searchData.data[0].id;
      }
    }
  }

  return { config, matchedClient, asaasCustomerId };
}

async function handleAsaasPortalInvoices(request, env, asaasEnv) {
  const body = await request.json().catch(() => null);
  let resolved;
  try {
    resolved = await resolveVerifiedPortalClientAndAsaasCustomer(body, asaasEnv, env);
  } catch (err) {
    return jsonResponse(request, env, 403, { error: err.message });
  }

  if (!resolved.config || !resolved.asaasCustomerId) {
    return jsonResponse(request, env, 200, { payments: [] });
  }

  const payRes = await asaasFetch(
    resolved.config,
    `/payments?customer=${encodeURIComponent(resolved.asaasCustomerId)}&limit=50`,
    { method: "GET" }
  );
  if (!payRes.ok) {
    return jsonResponse(request, env, 502, { error: "Erro ao consultar faturas no Asaas." });
  }
  const payData = await payRes.json();
  const payments = Array.isArray(payData.data)
    ? payData.data
        .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())
        .map(sanitizeInvoice)
    : [];

  return jsonResponse(request, env, 200, { payments });
}

async function handleAsaasPortalPaymentCode(request, env, asaasEnv) {
  const body = await request.json().catch(() => null);
  if (!body || !body.paymentId || !["pix", "barcode"].includes(body.codeType)) {
    return jsonResponse(request, env, 400, { error: "Parâmetros inválidos." });
  }

  let resolved;
  try {
    resolved = await resolveVerifiedPortalClientAndAsaasCustomer(body, asaasEnv, env);
  } catch (err) {
    return jsonResponse(request, env, 403, { error: err.message });
  }

  if (!resolved.config) {
    return jsonResponse(request, env, 503, { error: "Integração Asaas não configurada para esta loja." });
  }
  if (!resolved.asaasCustomerId) {
    return jsonResponse(request, env, 403, { error: "Cliente não localizado no Asaas." });
  }

  const paymentId = String(body.paymentId);
  const verifyPayRes = await asaasFetch(resolved.config, `/payments/${encodeURIComponent(paymentId)}`, {
    method: "GET",
  });
  if (!verifyPayRes.ok) {
    return jsonResponse(request, env, 404, { error: "Cobrança não encontrada." });
  }
  const paymentObj = await verifyPayRes.json();
  if (paymentObj.customer !== resolved.asaasCustomerId) {
    return jsonResponse(request, env, 403, { error: "Cobrança não pertence ao cliente autenticado." });
  }

  const subPath = body.codeType === "pix" ? "pixQrCode" : "identificationField";
  const codeRes = await asaasFetch(
    resolved.config,
    `/payments/${encodeURIComponent(paymentId)}/${subPath}`,
    { method: "GET" }
  );
  if (!codeRes.ok) {
    return jsonResponse(request, env, codeRes.status, {
      error: "Não foi possível obter os dados de pagamento.",
    });
  }
  const codeData = await codeRes.json();
  return jsonResponse(request, env, 200, {
    payload: codeData.payload || null,
    identificationField: codeData.identificationField || null,
  });
}

// -------------------- ABACATEPAY BACKEND HANDLERS --------------------

async function abacateFetch(apiKey, path, options = {}) {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${apiKey}`);
  headers.set("Accept", "application/json");
  headers.set("User-Agent", "VitrinePay-Backend/1.0");
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  return fetch(`https://api.abacatepay.com${path}`, {
    method: options.method || "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    redirect: "follow",
  });
}

async function handleAbacateHealth(request, env) {
  let caller;
  try {
    caller = await authenticateAdminOrSeller(request, env);
  } catch (err) {
    return jsonResponse(request, env, 401, { error: err.message });
  }

  const apiKey = await getStoreAbacateKey(caller.email, env);
  if (!apiKey) {
    return jsonResponse(request, env, 503, {
      error: "Nenhuma chave AbacatePay cadastrada para esta loja no servidor.",
    });
  }

  let res = await abacateFetch(apiKey, "/v2/customers/list", { method: "GET" });
  if (!res.ok) {
    const v1Res = await abacateFetch(apiKey, "/v1/customer/list", { method: "GET" });
    if (v1Res.ok || v1Res.status === 401) {
      res = v1Res;
    }
  }

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    return jsonResponse(request, env, res.status, {
      error: errData?.error || `Erro na API (${res.status})`,
    });
  }

  return jsonResponse(request, env, 200, { ok: true });
}

function isSafeRedirectUrl(urlStr, env) {
  try {
    const u = new URL(urlStr);
    return isAllowedOrigin(u.origin, env);
  } catch {
    return false;
  }
}

async function handleAbacateCheckout(request, env) {
  const body = await request.json().catch(() => null);
  const storeEmail = normalizeStoreEmail(body?.storeEmail);
  if (!storeEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(storeEmail)) {
    return jsonResponse(request, env, 400, { error: "Estabelecimento inválido." });
  }

  const apiKey = await getStoreAbacateKey(storeEmail, env);
  if (!apiKey) {
    return jsonResponse(request, env, 503, { error: "AbacatePay não configurado para esta loja." });
  }

  const priceCents = parseInt(body?.priceCents || "0", 10);
  if (!body || !body.orderNum || !Number.isFinite(priceCents) || priceCents <= 0) {
    return jsonResponse(request, env, 400, { error: "Dados do pedido inválidos." });
  }

  if (!isSafeRedirectUrl(body.returnUrl, env) || !isSafeRedirectUrl(body.completionUrl, env)) {
    return jsonResponse(request, env, 400, { error: "URL de retorno inválida." });
  }

  const orderNum = String(body.orderNum).slice(0, 64);
  const customerName = String(body.customerName || "Cliente").slice(0, 120);

  const prodRes = await abacateFetch(apiKey, "/v2/products/create", {
    method: "POST",
    body: {
      externalId: orderNum,
      name: `Pedido #${orderNum}`,
      price: priceCents,
      currency: "BRL",
      description: `Compra de ${customerName}`,
    },
  });

  if (prodRes.ok) {
    const prodData = await prodRes.json();
    const productId = prodData?.data?.id || prodData?.id;
    if (productId) {
      const checkoutRes = await abacateFetch(apiKey, "/v2/checkouts/create", {
        method: "POST",
        body: {
          items: [{ id: productId, quantity: 1 }],
          returnUrl: body.returnUrl,
          completionUrl: body.completionUrl,
        },
      });
      if (checkoutRes.ok) {
        const checkoutData = await checkoutRes.json();
        const checkoutUrl = checkoutData?.data?.url || checkoutData?.url;
        if (checkoutUrl) {
          return jsonResponse(request, env, 200, { url: checkoutUrl });
        }
      }
    }
  }

  const v1Res = await abacateFetch(apiKey, "/v1/billing/create", {
    method: "POST",
    body: {
      frequency: "ONE_TIME",
      methods: ["PIX"],
      products: [
        {
          externalId: orderNum,
          name: `Pedido #${orderNum}`,
          quantity: 1,
          price: priceCents,
          description: `Compra de ${customerName}`,
        },
      ],
      returnUrl: body.returnUrl,
      completionUrl: body.completionUrl,
    },
  });

  if (v1Res.ok) {
    const checkoutData = await v1Res.json();
    const checkoutUrl = checkoutData?.data?.url || checkoutData?.url;
    if (checkoutUrl) {
      return jsonResponse(request, env, 200, { url: checkoutUrl });
    }
  }

  return jsonResponse(request, env, 502, { error: "Não foi possível gerar checkout AbacatePay." });
}

// -------------------- MAIN WORKER ENTRYPOINT --------------------

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    if (origin && !isAllowedOrigin(origin, env)) {
      return new Response(JSON.stringify({ error: "Origem não autorizada." }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(request, env),
      });
    }

    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      if (request.method === "POST" && path === "/auth/seller-session") {
        return await handleSellerSession(request, env);
      }

      if (request.method === "GET" && path === "/api/store/secrets") {
        return await handleGetStoreSecretsStatus(request, env);
      }
      if (request.method === "POST" && path === "/api/store/secrets") {
        return await handleSaveStoreSecrets(request, env);
      }

      const asaasMatch = path.match(/^\/api\/asaas\/(sandbox|production)\/(.+)$/);
      if (asaasMatch) {
        const [, asaasEnv, subRoute] = asaasMatch;
        if (request.method === "GET" && subRoute === "health") {
          return await handleAsaasHealth(request, env, asaasEnv);
        }
        if (request.method === "POST" && subRoute === "charges") {
          return await handleAsaasCreateCharges(request, env, asaasEnv);
        }
        if (request.method === "POST" && subRoute === "orders/cancel-billing") {
          return await handleAsaasCancelOrderBilling(request, env, asaasEnv);
        }
        if (request.method === "POST" && subRoute === "portal/invoices") {
          return await handleAsaasPortalInvoices(request, env, asaasEnv);
        }
        if (request.method === "POST" && subRoute === "portal/payment-code") {
          return await handleAsaasPortalPaymentCode(request, env, asaasEnv);
        }
      }

      if (request.method === "GET" && path === "/api/abacatepay/health") {
        return await handleAbacateHealth(request, env);
      }
      if (request.method === "POST" && path === "/api/abacatepay/checkout") {
        return await handleAbacateCheckout(request, env);
      }

      return jsonResponse(request, env, 404, {
        error: "Rota não encontrada no backend Vitrine Pay.",
      });
    } catch (error) {
      return jsonResponse(request, env, 500, {
        error: error?.message || "Erro interno no backend.",
      });
    }
  },
};
