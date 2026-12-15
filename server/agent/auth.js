import crypto from 'node:crypto';

export const VALID_SCOPES = Object.freeze([
  'quotes:read',
  'quotes:write',
  'quotes:delete',
  'products:read',
  'products:write',
  'products:delete',
  'caterings:read',
  'caterings:write',
  'caterings:delete',
]);

export const KEY_PREFIX = 'mck_live_';

/**
 * Risposta JSON di errore uniforme per tutte le rotte agent e admin-keys.
 */
export function sendError(res, status, code, message, details) {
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
 * Calcola l'hash SHA-256 esadecimale della chiave API.
 */
export function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey), 'utf8').digest('hex');
}

/**
 * Genera una nuova chiave API nel formato mck_live_<32+ byte base64url>.
 */
export function generateApiKey() {
  const randomPart = crypto.randomBytes(32).toString('base64url');
  const rawKey = `${KEY_PREFIX}${randomPart}`;
  const keyPrefix = rawKey.slice(0, 16);
  const keyHash = hashApiKey(rawKey);
  return { rawKey, keyPrefix, keyHash };
}

/**
 * Confronto a tempo costante tra due stringhe UTF-8.
 */
export function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Rate limiter in-memory con finestra fissa e pulizia periodica delle entry scadute.
 */
export function createRateLimiter({ windowMs = 60_000, maxRequests = 120, now = Date.now } = {}) {
  const buckets = new Map();

  function prune(currentTime) {
    if (buckets.size <= 500) return;
    for (const [k, entry] of buckets.entries()) {
      if (entry.resetAt <= currentTime) {
        buckets.delete(k);
      }
    }
  }

  function check(id) {
    const currentTime = now();
    let entry = buckets.get(id);
    if (!entry || entry.resetAt <= currentTime) {
      prune(currentTime);
      entry = { count: 0, resetAt: currentTime + windowMs };
      buckets.set(id, entry);
    }

    entry.count += 1;
    const allowed = entry.count <= maxRequests;
    const remaining = Math.max(0, maxRequests - entry.count);
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - currentTime) / 1000));

    return {
      allowed,
      remaining,
      resetAt: entry.resetAt,
      retryAfterSeconds,
    };
  }

  return { check };
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  return match[1];
}

/**
 * Middleware di autenticazione Bearer per l'API Agent (/api/agent/*).
 * Applica rate limit per IP e per chiave, verifica hash e stato revoca,
 * e aggiorna last_used_at in fire-and-forget.
 */
export function createAuthMiddleware(store, { rateLimitWindowMs = 60_000, rateLimitMax = 120, now = Date.now } = {}) {
  const limiter = createRateLimiter({ windowMs: rateLimitWindowMs, maxRequests: rateLimitMax, now });

  return async function agentAuthMiddleware(req, res, next) {
    res.setHeader('Cache-Control', 'no-store');

    const ipCheck = limiter.check(`ip:${getClientIp(req)}`);
    if (!ipCheck.allowed) {
      res.setHeader('Retry-After', String(ipCheck.retryAfterSeconds));
      return sendError(res, 429, 'RATE_LIMIT_EXCEEDED', 'Troppe richieste. Riprova più tardi.');
    }

    const token = extractBearerToken(req);
    if (!token || !token.startsWith(KEY_PREFIX)) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Chiave API mancante o non valida.');
    }

    try {
      const keyHash = hashApiKey(token);
      const keyRecord = await store.findApiKeyByHash(keyHash);

      if (!keyRecord || keyRecord.revoked_at || !timingSafeEqualStrings(keyHash, keyRecord.key_hash)) {
        return sendError(res, 401, 'UNAUTHORIZED', 'Chiave API mancante, revocata o non valida.');
      }

      const keyCheck = limiter.check(`key:${keyRecord.id}`);
      if (!keyCheck.allowed) {
        res.setHeader('Retry-After', String(keyCheck.retryAfterSeconds));
        return sendError(res, 429, 'RATE_LIMIT_EXCEEDED', 'Limite di richieste per chiave API superato.');
      }

      req.agentKey = {
        id: keyRecord.id,
        name: keyRecord.name,
        key_prefix: keyRecord.key_prefix,
        scopes: Array.isArray(keyRecord.scopes) ? keyRecord.scopes : [],
        created_at: keyRecord.created_at,
        last_used_at: keyRecord.last_used_at,
        owner: keyRecord.owner ?? null,
      };

      // Aggiornamento asincrono fire-and-forget per non bloccare la risposta
      Promise.resolve(store.touchApiKeyLastUsed(keyRecord.id)).catch(() => {});

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Verifica che la chiave autenticata possieda lo scope richiesto.
 */
export function requireScope(scope) {
  return function scopeMiddleware(req, res, next) {
    if (!req.agentKey) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Autenticazione richiesta.');
    }
    if (!Array.isArray(req.agentKey.scopes) || !req.agentKey.scopes.includes(scope)) {
      return sendError(res, 403, 'FORBIDDEN', `Permesso insufficiente: richiesto scope '${scope}'.`);
    }
    return next();
  };
}

/**
 * Middleware per la gestione chiavi admin (/api/agent-keys/*).
 *
 * NOTA SUL LIMITE PREESISTENTE DI AUTENTICAZIONE ADMIN:
 * Il sistema di login admin esistente (server/routes/auth.js) confronta password in chiaro
 * e restituisce un token statico ('mock-jwt-token-123'), mentre le altre rotte admin
 * (/api/products, /api/caterings, /api/quotes, ecc.) non applicano alcun middleware di verifica.
 * Per non rompere i flussi admin esistenti senza modificare server/routes/auth.js (fuori scope),
 * questo middleware richiede comunque un Bearer token valido confrontato in timing-safe con
 * ADMIN_API_TOKEN configurata nell'ambiente: senza, fail-closed 503 (il token mock noto nel
 * codice NON è accettato, perché permetterebbe a chiunque di crearsi una chiave persistente).
 * Il login admin restituisce quel token solo dopo la verifica password. Rate limit per IP +
 * Cache-Control: no-store.
 */
export function createAdminAuthMiddleware({
  expectedToken,
  authenticateAdminSession,
  rateLimitWindowMs = 60_000,
  rateLimitMax = 60,
  now = Date.now,
} = {}) {
  const limiter = createRateLimiter({ windowMs: rateLimitWindowMs, maxRequests: rateLimitMax, now });

  return async function adminAuthMiddleware(req, res, next) {
    res.setHeader('Cache-Control', 'no-store');

    const ipCheck = limiter.check(`admin:${getClientIp(req)}`);
    if (!ipCheck.allowed) {
      res.setHeader('Retry-After', String(ipCheck.retryAfterSeconds));
      return sendError(res, 429, 'RATE_LIMIT_EXCEEDED', 'Troppe richieste. Riprova più tardi.');
    }

    const token = extractBearerToken(req);
    const expected = expectedToken ?? process.env.ADMIN_API_TOKEN;

    // 1. Se viene inviato un Bearer token, applica sempre verifica timing-safe fail-closed
    if (token) {
      if (!expected) {
        return sendError(
          res,
          503,
          'ADMIN_TOKEN_NOT_CONFIGURED',
          "Gestione chiavi non attiva: configura ADMIN_API_TOKEN nell'ambiente del server."
        );
      }
      if (!timingSafeEqualStrings(token, expected)) {
        return sendError(res, 401, 'UNAUTHORIZED', 'Autenticazione amministratore richiesta.');
      }
      return next();
    }

    // 2. Senza Bearer token, supporta sessione admin cookie (con verifica CSRF su mutazioni)
    if (typeof authenticateAdminSession === 'function') {
      try {
        const sessionAuth = await authenticateAdminSession(req, {
          allowedScopes: ['full'],
          checkCsrf: true,
        });
        if (sessionAuth.ok) {
          return next();
        }
        if (sessionAuth.hasCookie) {
          return sendError(res, sessionAuth.status, sessionAuth.code, sessionAuth.message);
        }
      } catch (err) {
        return next(err);
      }
    }

    if (!expected && typeof authenticateAdminSession !== 'function') {
      return sendError(
        res,
        503,
        'ADMIN_TOKEN_NOT_CONFIGURED',
        "Gestione chiavi non attiva: configura ADMIN_API_TOKEN nell'ambiente del server."
      );
    }

    return sendError(res, 401, 'UNAUTHORIZED', 'Autenticazione amministratore richiesta.');
  };
}
