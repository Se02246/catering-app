import crypto from 'node:crypto';

export const KEY_PREFIX = 'bmk_live_';

export const ALL_SCOPES = Object.freeze([
  'messages:send',
  'messages:read',
  'messages:reply',
  'permissions:read',
  'permissions:write',
  'admin',
]);

export const DEFAULT_MUSE_SCOPES = Object.freeze([
  'messages:send',
  'messages:read',
  'messages:reply',
  'permissions:read',
  'permissions:write',
]);

export const DEFAULT_LIMITS = Object.freeze({
  rateLimitSendPerHour: 60,
  rateLimitReadPerHour: 600,
  rateLimitSignalPerMinute: 120,
  rateLimitAdminPerMinute: 60,
  maxBodyBytes: 65536,
  maxPayloadBytes: 16384,
  maxMessagesPerThread: 20,
  maxActiveKeysPerParticipant: 4,
});

/**
 * Errore HTTP strutturato per tutte le rotte /api/bacheca/*.
 */
export class BachecaError extends Error {
  constructor(status, code, message, details, headers) {
    super(message);
    this.name = 'BachecaError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

/**
 * Invia una risposta di errore JSON uniforme nello stile server/agent/auth.js.
 */
export function sendBachecaError(res, status, code, message, details, headers) {
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      res.setHeader(k, v);
    }
  }
  const payload = {
    error: {
      code,
      message,
    },
  };
  if (details !== undefined) {
    payload.error.details = details;
  }
  return res.status(status).json(payload);
}

/**
 * Applica gli header di sicurezza HTTP per gli endpoint bacheca.
 */
export function applyBachecaSecurityHeaders(res, { cacheControl = 'no-store' } = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
  );
  res.setHeader('Cache-Control', cacheControl);
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input), 'utf8').digest('hex');
}

export function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Genera una nuova chiave Bearer bacheca con prefisso bmk_live_.
 */
export function generateApiKey() {
  const secretPart = crypto.randomBytes(24).toString('hex');
  const rawKey = `${KEY_PREFIX}${secretPart}`;
  return {
    rawKey,
    keyHash: sha256Hex(rawKey),
    keyPrefix: rawKey.slice(0, 15),
  };
}

/**
 * Genera un token casuale non enumerabile per l'endpoint segnale pubblico.
 */
export function generateSignalToken() {
  return crypto.randomBytes(24).toString('hex');
}

export function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim() !== '') {
    const first = forwarded.split(',', 1)[0]?.trim();
    if (first) return first;
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = header.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENSITIVE_KEY_RE =
  /^(password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|private[_-]?key|credit[_-]?card|card[_-]?number|cvv|cvc|pin)$/i;

const SECRET_PATTERNS = [
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i, reason: 'Bearer authorization token detected' },
  {
    re: /\b(bmk|omk|mck)_(live|test)_[A-Za-z0-9_-]{12,}/i,
    reason: 'API key prefix (bmk_/omk_/mck_) detected',
  },
  { re: /\bsk[-_](live|test|proj)?[-_]?[A-Za-z0-9]{16,}/i, reason: 'Secret API key prefix detected' },
  { re: /\b(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/, reason: 'GitHub token detected' },
  { re: /\bAIza[0-9A-Za-z_-]{30,}/, reason: 'Google API key detected' },
  { re: /\bxox[baprs]-[0-9A-Za-z-]{16,}/, reason: 'Slack token detected' },
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, reason: 'Private key PEM block detected' },
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
    reason: 'JWT token detected',
  },
  {
    re: /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)\s*[:=]\s*\S{4,}/i,
    reason: 'Credential assignment (password=/secret=/api_key=) detected',
  },
];

function checkStringForSecrets(text) {
  for (const { re, reason } of SECRET_PATTERNS) {
    if (re.test(text)) {
      return reason;
    }
  }

  // Rimuove URL HTTP/HTTPS prima della scansione ad alta entropia
  // per non bloccare link Google Maps o link operativi legittimi.
  const withoutUrls = text.replace(/https?:\/\/\S+/gi, ' ');
  const tokens = withoutUrls.split(/\s+/);
  for (const rawToken of tokens) {
    const token = rawToken.replace(/^["'`([{<,;:.!?]+|["'`)\]}>,;:.!?]+$/g, '');
    if (token.length < 32 || UUID_PATTERN.test(token)) {
      continue;
    }
    if (/^[A-Za-z0-9_+/=-]{32,}$/.test(token)) {
      const hasLetters = /[A-Za-z]/.test(token);
      const hasDigits = /[0-9]/.test(token);
      const isHexLike = /^[a-f0-9]{32,}$/i.test(token);
      if ((hasLetters && hasDigits) || isHexLike || token.length >= 48) {
        return 'Long token-like secret sequence detected';
      }
    }
  }

  return null;
}

function scanPayloadValue(value, depth = 0) {
  if (depth > 10 || value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    return checkStringForSecrets(value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = scanPayloadValue(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k) && v !== null && v !== undefined && String(v).trim() !== '') {
        return `Sensitive payload field "${k}" is not allowed`;
      }
      const keyHit = checkStringForSecrets(k);
      if (keyHit) return keyHit;
      const valHit = scanPayloadValue(v, depth + 1);
      if (valHit) return valHit;
    }
  }
  return null;
}

/**
 * Rileva pattern evidenti di chiavi, token, password o campi sensibili.
 */
export function detectSecrets(body, payload = null, extraText = null) {
  const bodyHit = checkStringForSecrets(body);
  if (bodyHit) {
    return { found: true, reason: bodyHit };
  }
  if (extraText) {
    const extraHit = checkStringForSecrets(extraText);
    if (extraHit) {
      return { found: true, reason: extraHit };
    }
  }
  if (payload) {
    const payloadHit = scanPayloadValue(payload);
    if (payloadHit) {
      return { found: true, reason: payloadHit };
    }
  }
  return { found: false };
}

function sortJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortJsonValue(value[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(sortJsonValue(value));
}

/**
 * Rate limiter in-memory a finestra mobile con orologio iniettabile.
 */
export class RateLimiter {
  constructor() {
    this.buckets = new Map();
    this.checkCount = 0;
  }

  check(key, limit, windowMs, nowMs = Date.now()) {
    this.checkCount += 1;
    if (this.checkCount % 500 === 0) {
      this.prune(nowMs);
    }

    const cutoff = nowMs - windowMs;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [], windowMs };
      this.buckets.set(key, bucket);
    } else {
      bucket.windowMs = windowMs;
    }

    while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
      bucket.timestamps.shift();
    }

    if (bucket.timestamps.length >= limit) {
      const oldest = bucket.timestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1000, oldest + windowMs - nowMs);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        remaining: 0,
      };
    }

    bucket.timestamps.push(nowMs);
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, limit - bucket.timestamps.length),
    };
  }

  prune(nowMs) {
    for (const [key, bucket] of this.buckets.entries()) {
      const cutoff = nowMs - bucket.windowMs;
      while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
        bucket.timestamps.shift();
      }
      if (bucket.timestamps.length === 0) {
        this.buckets.delete(key);
      }
    }
  }
}
