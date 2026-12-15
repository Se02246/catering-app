import {
  AdminAuthError,
  SESSION_COOKIE_NAME,
  applyAuthSecurityHeaders,
  getClientIp,
  getUserAgent,
  parseCookies,
  resolveAuthConfig,
  sendAdminAuthError,
  sha256Hex,
  timingSafeEqualStrings,
  verifyCsrfForSessionRequest,
} from './security.js';

const TOUCH_THROTTLE_MS = 5 * 60_000;

function extractBearerToken(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== 'string') return null;
  const match = header.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export function createAdminAuthMiddleware({
  store,
  config: configOverrides = {},
  now = Date.now,
} = {}) {
  const config = resolveAuthConfig(configOverrides);

  async function resolveSession(req) {
    const cookies = parseCookies(req);
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken || typeof rawToken !== 'string') {
      return { hasCookie: false, session: null, user: null };
    }

    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const tokenHash = sha256Hex(rawToken);
    const row = await store.findActiveSessionByTokenHash(tokenHash, nowIso);
    if (!row) {
      return { hasCookie: true, session: null, user: null };
    }

    const session = {
      id: row.id,
      admin_user_id: row.admin_user_id,
      csrf_token: row.csrf_token,
      auth_method: row.auth_method,
      scope: row.scope,
      passkey_id: row.passkey_id,
      user_agent: row.user_agent,
      ip_address: row.ip_address,
      created_at: row.created_at,
      last_seen_at: row.last_seen_at,
      idle_expires_at: row.idle_expires_at,
      expires_at: row.expires_at,
    };

    const user = {
      id: row.admin_user_id,
      email: row.user_email,
      display_name: row.user_display_name,
      role: row.user_role,
      status: row.user_status,
      webauthn_user_id: row.user_webauthn_user_id,
    };

    const lastSeenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
    if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs >= TOUCH_THROTTLE_MS) {
      const nextIdleIso = new Date(nowMs + config.sessionIdleMs).toISOString();
      Promise.resolve(store.touchSession(session.id, nowIso, nextIdleIso)).catch(() => {});
    }

    return { hasCookie: true, session, user };
  }

  /**
   * Verifica la sessione cookie (e CSRF per le mutazioni) senza inviare la risposta.
   * Usato anche da /api/agent-keys e /api/bacheca/admin per supportare sessione cookie
   * mantenendo intatto il meccanismo Bearer fail-closed per chiamate server-to-server.
   */
  async function authenticateAdminSession(
    req,
    { allowedScopes = ['full'], checkCsrf = true } = {}
  ) {
    let resolved;
    try {
      resolved = await resolveSession(req);
    } catch (err) {
      if (err instanceof AdminAuthError) {
        return {
          ok: false,
          hasCookie: true,
          status: err.status,
          code: err.code,
          message: err.message,
        };
      }
      throw err;
    }

    if (!resolved.hasCookie) {
      return {
        ok: false,
        hasCookie: false,
        status: 401,
        code: 'UNAUTHORIZED',
        message: 'Autenticazione amministratore richiesta.',
      };
    }

    if (!resolved.session || !resolved.user) {
      return {
        ok: false,
        hasCookie: true,
        status: 401,
        code: 'SESSION_EXPIRED',
        message: 'Sessione scaduta o non valida. Effettua nuovamente l\'accesso.',
      };
    }

    if (!allowedScopes.includes(resolved.session.scope)) {
      return {
        ok: false,
        hasCookie: true,
        status: 403,
        code: 'PASSKEY_SETUP_REQUIRED',
        message: 'Completa la registrazione di una Passkey per accedere al pannello amministratore.',
      };
    }

    if (checkCsrf) {
      const csrfResult = verifyCsrfForSessionRequest(req, resolved.session, config.allowedOrigins);
      if (!csrfResult.ok) {
        Promise.resolve(
          store.writeAuditLog({
            admin_user_id: resolved.user.id,
            actor_email: resolved.user.email,
            event_type: 'csrf_rejected',
            success: false,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req),
            detail: { reason: csrfResult.reason, method: req.method, path: req.originalUrl || req.url },
          })
        ).catch(() => {});

        return {
          ok: false,
          hasCookie: true,
          status: 403,
          code: 'CSRF_INVALID',
          message: 'Verifica di sicurezza CSRF non superata. Ricarica la pagina e riprova.',
        };
      }
    }

    req.adminSession = resolved.session;
    req.adminUser = resolved.user;
    req.adminAuthMethod = 'session_cookie';

    return {
      ok: true,
      hasCookie: true,
      session: resolved.session,
      user: resolved.user,
    };
  }

  /**
   * Middleware opzionale per rotte pubbliche che espongono campi extra solo ad admin autenticati
   * (es. GET /api/reviews mostra author_email solo con sessione admin piena).
   * Nessuna query al DB se il cookie di sessione non è presente.
   */
  async function attachAdminSession(req, res, next) {
    try {
      const resolved = await resolveSession(req);
      if (resolved.session && resolved.user && resolved.session.scope === 'full') {
        req.adminSession = resolved.session;
        req.adminUser = resolved.user;
        req.adminAuthMethod = 'session_cookie';
      }
    } catch {
      // Non blocca mai le rotte pubbliche in caso di errori transitori auth
    }
    return next();
  }

  /**
   * Middleware di protezione per rotte admin.
   */
  function requireAdmin({
    allowedScopes = ['full'],
    checkCsrf = true,
    allowBearerToken = false,
    expectedBearerToken,
  } = {}) {
    return async function requireAdminMiddleware(req, res, next) {
      applyAuthSecurityHeaders(res);

      const bearer = extractBearerToken(req);
      if (allowBearerToken && bearer) {
        const expected =
          expectedBearerToken !== undefined ? expectedBearerToken : process.env.ADMIN_API_TOKEN;
        if (!expected) {
          return sendAdminAuthError(
            res,
            503,
            'ADMIN_TOKEN_NOT_CONFIGURED',
            "Autenticazione Bearer non configurata: imposta ADMIN_API_TOKEN nell'ambiente del server."
          );
        }
        if (!timingSafeEqualStrings(bearer, expected)) {
          return sendAdminAuthError(res, 401, 'UNAUTHORIZED', 'Autenticazione amministratore richiesta.');
        }
        req.adminAuthMethod = 'bearer_token';
        return next();
      }

      try {
        const authResult = await authenticateAdminSession(req, { allowedScopes, checkCsrf });
        if (!authResult.ok) {
          return sendAdminAuthError(res, authResult.status, authResult.code, authResult.message);
        }
        return next();
      } catch (err) {
        console.error('[AdminAuth Middleware Error]', err?.message || err);
        return sendAdminAuthError(res, 500, 'INTERNAL_ERROR', 'Errore interno del server.');
      }
    };
  }

  return {
    config,
    resolveSession,
    authenticateAdminSession,
    attachAdminSession,
    requireAdmin,
  };
}
