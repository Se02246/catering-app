import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'muse_admin_session';

export const DEFAULT_RP_ID = 'musecatering.ordermaster.it';
export const DEFAULT_RP_NAME = 'Muse Catering Admin';
export const DEFAULT_ORIGIN = 'https://musecatering.ordermaster.it';

export const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const SENSITIVE_AUDIT_KEY_RE =
  /(password|passwd|pwd|secret|token|code|hash|cookie|authorization|private[_-]?key|api[_-]?key|salt|challenge)/i;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export class AdminAuthError extends Error {
  constructor(status, code, message, details, headers) {
    super(message);
    this.name = 'AdminAuthError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export function sendAdminAuthError(res, status, code, message, details, headers) {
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

export function applyAuthSecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function normalizeEmail(email) {
  if (typeof email !== 'string') return '';
  return email.trim().toLowerCase();
}

export function isValidEmail(email) {
  const normalized = normalizeEmail(email);
  return normalized.length >= 5 && normalized.length <= 254 && EMAIL_RE.test(normalized);
}

export function parseAdminEmails(envValue) {
  if (typeof envValue !== 'string' || !envValue.trim()) return [];
  return Array.from(
    new Set(
      envValue
        .split(',')
        .map((item) => normalizeEmail(item))
        .filter((item) => isValidEmail(item))
    )
  );
}

export function generateSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function generateCsrfToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function generateWebAuthnUserId() {
  return crypto.randomBytes(32).toString('base64url');
}

export function generateEmailCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function generateCodeSalt() {
  return crypto.randomBytes(16).toString('hex');
}

export function resolveHmacSecret(explicitSecret) {
  if (typeof explicitSecret === 'string' && explicitSecret.trim().length > 0) {
    return explicitSecret.trim();
  }
  const envSecret = process.env.ADMIN_AUTH_SECRET;
  if (typeof envSecret === 'string' && envSecret.trim().length > 0) {
    return envSecret.trim();
  }
  const fallbackToken = process.env.ADMIN_API_TOKEN;
  if (typeof fallbackToken === 'string' && fallbackToken.trim().length > 0) {
    return crypto
      .createHmac('sha256', fallbackToken.trim())
      .update('muse-admin-auth-code-hmac-key:v1', 'utf8')
      .digest('hex');
  }
  return '';
}

export function hashEmailCode(code, salt, hmacSecret) {
  const normalizedCode = String(code).trim();
  const payload = `${salt}:${normalizedCode}`;
  if (hmacSecret) {
    return crypto.createHmac('sha256', hmacSecret).update(payload, 'utf8').digest('hex');
  }
  return crypto.createHash('sha256').update(`muse-code-v1:${payload}`, 'utf8').digest('hex');
}

export function verifyEmailCodeHash(code, salt, expectedHash, hmacSecret) {
  if (typeof code !== 'string' || typeof salt !== 'string' || typeof expectedHash !== 'string') {
    return false;
  }
  const computed = hashEmailCode(code, salt, hmacSecret);
  return timingSafeEqualStrings(computed, expectedHash);
}

export function parseCookies(req) {
  const header = req?.headers?.cookie;
  const cookies = Object.create(null);
  if (typeof header !== 'string' || !header.trim()) {
    return cookies;
  }
  const parts = header.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

export function isSecureRequest(req, { forceSecure } = {}) {
  if (typeof forceSecure === 'boolean') return forceSecure;
  if (process.env.NODE_ENV === 'production') return true;
  if (req?.secure) return true;
  const proto = req?.headers?.['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') {
    return true;
  }
  return false;
}

export function buildSessionCookie(rawToken, { maxAgeSeconds, secure = true, sameSite = 'Lax' } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${sameSite}`,
  ];
  if (Number.isFinite(maxAgeSeconds) && maxAgeSeconds >= 0) {
    parts.push(`Max-Age=${Math.floor(maxAgeSeconds)}`);
  }
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearSessionCookie({ secure = true, sameSite = 'Lax' } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    `SameSite=${sameSite}`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function getClientIp(req) {
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim() !== '') {
    const first = forwarded.split(',', 1)[0]?.trim();
    if (first) return first;
  }
  return req?.ip || req?.socket?.remoteAddress || 'unknown';
}

export function getUserAgent(req) {
  const ua = req?.headers?.['user-agent'];
  if (typeof ua !== 'string') return '';
  return ua.trim().slice(0, 256);
}

export function parseCsvOrigins(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim().replace(/\/+$/, '')).filter(Boolean);
  }
  if (typeof value !== 'string' || !value.trim()) return [];
  return value
    .split(',')
    .map((v) => v.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

export function resolveAuthConfig(overrides = {}) {
  const webauthnOrigins = parseCsvOrigins(
    overrides.webauthnOrigins ?? process.env.WEBAUTHN_ORIGIN ?? DEFAULT_ORIGIN
  );
  const extraCorsOrigins = parseCsvOrigins(
    overrides.corsOrigins ?? process.env.CORS_ALLOWED_ORIGINS ?? ''
  );
  const rpID = String(overrides.rpID ?? process.env.WEBAUTHN_RP_ID ?? DEFAULT_RP_ID).trim();
  const rpName = String(overrides.rpName ?? process.env.WEBAUTHN_RP_NAME ?? DEFAULT_RP_NAME).trim();
  const adminEmails =
    overrides.adminEmails !== undefined
      ? Array.isArray(overrides.adminEmails)
        ? overrides.adminEmails.map(normalizeEmail).filter(isValidEmail)
        : parseAdminEmails(String(overrides.adminEmails))
      : parseAdminEmails(process.env.ADMIN_EMAIL || '');

  const legacyFlagRaw = String(
    overrides.legacyLoginFlag ?? process.env.ADMIN_LEGACY_LOGIN ?? 'auto'
  )
    .trim()
    .toLowerCase();

  const allowFullSessionFromEmailCode =
    overrides.allowFullSessionFromEmailCode !== undefined
      ? Boolean(overrides.allowFullSessionFromEmailCode)
      : String(process.env.ADMIN_EMAIL_CODE_ALLOW_FULL_SESSION || 'false').trim().toLowerCase() === 'true';

  const allowedOrigins = Array.from(new Set([...webauthnOrigins, ...extraCorsOrigins]));
  if (allowedOrigins.length === 0) {
    allowedOrigins.push(DEFAULT_ORIGIN);
  }

  return {
    rpID: rpID || DEFAULT_RP_ID,
    rpName: rpName || DEFAULT_RP_NAME,
    webauthnOrigins: webauthnOrigins.length > 0 ? webauthnOrigins : [DEFAULT_ORIGIN],
    allowedOrigins,
    adminEmails,
    hmacSecret: resolveHmacSecret(overrides.hmacSecret),
    legacyLoginFlag: legacyFlagRaw,
    allowFullSessionFromEmailCode,
    sessionTtlMs:
      (Number(overrides.sessionTtlHours ?? process.env.ADMIN_SESSION_TTL_HOURS) || 168) * 3600_000,
    sessionIdleMs:
      (Number(overrides.sessionIdleHours ?? process.env.ADMIN_SESSION_IDLE_HOURS) || 24) * 3600_000,
    setupSessionTtlMs:
      (Number(overrides.setupSessionTtlMinutes ?? process.env.ADMIN_SETUP_SESSION_TTL_MINUTES) || 15) *
      60_000,
    codeTtlMs: (Number(overrides.codeTtlMinutes) || 10) * 60_000,
    codeMaxAttempts: Number(overrides.codeMaxAttempts) || 5,
    challengeTtlMs: (Number(overrides.challengeTtlMinutes) || 5) * 60_000,
    antiEnumerationDelayMs:
      overrides.antiEnumerationDelayMs !== undefined
        ? Number(overrides.antiEnumerationDelayMs)
        : 220,
    forceSecureCookie: overrides.forceSecureCookie,
    sameSite: overrides.sameSite || 'Lax',
  };
}

export function isLocalDevOrigin(origin) {
  if (typeof origin !== 'string') return false;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

export function isOriginAllowed(origin, allowedOrigins = [], { allowLocalhost = process.env.NODE_ENV !== 'production' } = {}) {
  if (!origin || typeof origin !== 'string') return false;
  const cleaned = origin.trim().replace(/\/+$/, '');
  if (allowedOrigins.includes(cleaned)) return true;
  if (allowLocalhost && isLocalDevOrigin(cleaned)) return true;
  return false;
}

export function extractOriginFromRequest(req) {
  const origin = req?.headers?.origin;
  if (typeof origin === 'string' && origin.trim()) {
    return origin.trim().replace(/\/+$/, '');
  }
  const referer = req?.headers?.referer;
  if (typeof referer === 'string' && referer.trim()) {
    try {
      const parsed = new URL(referer);
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      return null;
    }
  }
  return null;
}

export function verifyCsrfForSessionRequest(req, session, allowedOrigins = [], { allowLocalhost = process.env.NODE_ENV !== 'production' } = {}) {
  const method = String(req?.method || 'GET').toUpperCase();
  if (!MUTATION_METHODS.has(method)) {
    return { ok: true };
  }

  // 1. Verifica Origin/Referer se presente (difesa in profondità oltre al synchronizer token)
  const requestOrigin = extractOriginFromRequest(req);
  if (requestOrigin) {
    const host = req?.headers?.host;
    const sameHostMatch =
      typeof host === 'string' &&
      host.trim() !== '' &&
      (requestOrigin === `https://${host.trim()}` || requestOrigin === `http://${host.trim()}`);
    if (!sameHostMatch && !isOriginAllowed(requestOrigin, allowedOrigins, { allowLocalhost })) {
      return { ok: false, reason: 'origin_not_allowed' };
    }
  }

  // 2. Synchronizer CSRF Token legato alla sessione server-side
  const headerToken = req?.headers?.['x-csrf-token'];
  if (typeof headerToken !== 'string' || !headerToken.trim()) {
    return { ok: false, reason: 'missing_csrf_token' };
  }
  if (!session?.csrf_token || !timingSafeEqualStrings(headerToken.trim(), session.csrf_token)) {
    return { ok: false, reason: 'invalid_csrf_token' };
  }

  return { ok: true };
}

export function sanitizeAuditDetail(value, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.slice(0, 300);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeAuditDetail(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_AUDIT_KEY_RE.test(k)) {
        continue;
      }
      out[k] = sanitizeAuditDetail(v, depth + 1);
    }
    return out;
  }
  return String(value).slice(0, 120);
}

/**
 * Rate limiter in-memory a finestra mobile con orologio iniettabile.
 */
export class SlidingWindowRateLimiter {
  constructor() {
    this.buckets = new Map();
    this.ops = 0;
  }

  check(key, limit, windowMs, nowMs = Date.now()) {
    this.ops += 1;
    if (this.ops % 500 === 0) {
      this.prune(nowMs);
    }

    const cutoff = nowMs - windowMs;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [], windowMs };
      this.buckets.set(key, bucket);
    } else {
      bucket.windowMs = Math.max(bucket.windowMs, windowMs);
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

/**
 * Blocco progressivo su fallimenti consecutivi per chiave (es. IP+email o IP).
 */
export class ProgressiveLockout {
  constructor({ decayMs = 30 * 60_000 } = {}) {
    this.entries = new Map();
    this.decayMs = decayMs;
  }

  check(key, nowMs = Date.now()) {
    const entry = this.entries.get(key);
    if (!entry) return { blocked: false, retryAfterSeconds: 0, failures: 0 };

    if (nowMs - entry.lastFailureAt > this.decayMs) {
      this.entries.delete(key);
      return { blocked: false, retryAfterSeconds: 0, failures: 0 };
    }

    if (entry.blockedUntil > nowMs) {
      return {
        blocked: true,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.blockedUntil - nowMs) / 1000)),
        failures: entry.failures,
      };
    }

    return { blocked: false, retryAfterSeconds: 0, failures: entry.failures };
  }

  recordFailure(key, nowMs = Date.now()) {
    let entry = this.entries.get(key);
    if (!entry || nowMs - entry.lastFailureAt > this.decayMs) {
      entry = { failures: 0, lastFailureAt: nowMs, blockedUntil: 0 };
    }
    entry.failures += 1;
    entry.lastFailureAt = nowMs;

    let penaltyMs = 0;
    if (entry.failures >= 10) {
      penaltyMs = 15 * 60_000;
    } else if (entry.failures >= 8) {
      penaltyMs = 5 * 60_000;
    } else if (entry.failures >= 5) {
      penaltyMs = 60_000;
    } else if (entry.failures >= 3) {
      penaltyMs = 15_000;
    }

    if (penaltyMs > 0) {
      entry.blockedUntil = nowMs + penaltyMs;
    }

    this.entries.set(key, entry);
    return {
      failures: entry.failures,
      retryAfterSeconds: penaltyMs > 0 ? Math.ceil(penaltyMs / 1000) : 0,
    };
  }

  reset(key) {
    this.entries.delete(key);
  }
}

export function inferDeviceNameFromUserAgent(ua = '') {
  const s = String(ua);
  if (/iPhone/i.test(s)) return 'iPhone';
  if (/iPad/i.test(s)) return 'iPad';
  if (/Android/i.test(s)) return 'Dispositivo Android';
  if (/Macintosh|Mac OS X/i.test(s)) return 'Mac';
  if (/Windows/i.test(s)) return 'PC Windows';
  if (/Linux/i.test(s)) return 'Dispositivo Linux';
  return 'Dispositivo Passkey';
}
