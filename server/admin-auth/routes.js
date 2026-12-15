import crypto from 'node:crypto';
import express from 'express';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { sendAdminLoginCodeEmail } from '../utils/email.js';
import { createAdminAuthMiddleware } from './middleware.js';
import {
  AdminAuthError,
  ProgressiveLockout,
  SESSION_COOKIE_NAME,
  SlidingWindowRateLimiter,
  applyAuthSecurityHeaders,
  buildClearSessionCookie,
  buildSessionCookie,
  generateCodeSalt,
  generateCsrfToken,
  generateEmailCode,
  generateSessionToken,
  generateWebAuthnUserId,
  getClientIp,
  getUserAgent,
  hashEmailCode,
  inferDeviceNameFromUserAgent,
  isSecureRequest,
  isValidEmail,
  normalizeEmail,
  parseCookies,
  resolveAuthConfig,
  sendAdminAuthError,
  sha256Hex,
  timingSafeEqualStrings,
  verifyCsrfForSessionRequest,
  verifyEmailCodeHash,
} from './security.js';

const GENERIC_EMAIL_CODE_REQUEST_MESSAGE =
  "Se l'indirizzo email è autorizzato, riceverai un codice monouso a 6 cifre entro pochi istanti.";

const GENERIC_INVALID_CODE_MESSAGE = 'Codice non valido o scaduto.';

function sleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatPublicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    display_name: user.display_name || null,
    role: user.role,
    status: user.status,
  };
}

function getFrontendUrl(req, config) {
  const origin = req?.headers?.origin;
  if (typeof origin === 'string' && origin.trim()) {
    return origin.trim().replace(/\/+$/, '');
  }
  return config.webauthnOrigins[0] || 'https://musecatering.ordermaster.it';
}

function enforceRateLimit(limiter, key, limit, windowMs, nowMs) {
  const check = limiter.check(key, limit, windowMs, nowMs);
  if (!check.allowed) {
    throw new AdminAuthError(
      429,
      'RATE_LIMIT_EXCEEDED',
      'Troppe richieste. Attendi prima di riprovare.',
      { retry_after_seconds: check.retryAfterSeconds },
      { 'Retry-After': String(check.retryAfterSeconds) }
    );
  }
}

function enforceLockout(lockout, key, nowMs) {
  const status = lockout.check(key, nowMs);
  if (status.blocked) {
    throw new AdminAuthError(
      429,
      'TOO_MANY_ATTEMPTS',
      'Troppi tentativi falliti. Riprova tra qualche istante.',
      { retry_after_seconds: status.retryAfterSeconds },
      { 'Retry-After': String(status.retryAfterSeconds) }
    );
  }
}

/**
 * Crea il router Express per /api/auth/* (e /auth/*) con Passkey WebAuthn,
 * codice email monouso a 6 cifre, sessioni server-side httpOnly, CSRF e transizione legacy.
 */
export function createAdminAuthRouter({
  store,
  middleware: externalMiddleware,
  config: configOverrides = {},
  now = Date.now,
  webauthn = {
    generateRegistrationOptions,
    verifyRegistrationResponse,
    generateAuthenticationOptions,
    verifyAuthenticationResponse,
  },
  sendEmail = sendAdminLoginCodeEmail,
} = {}) {
  const config = resolveAuthConfig(configOverrides);
  const middleware =
    externalMiddleware || createAdminAuthMiddleware({ store, config: configOverrides, now });

  const rateLimiter = new SlidingWindowRateLimiter();
  const lockout = new ProgressiveLockout();
  const router = express.Router();

  if (!config.hmacSecret && process.env.NODE_ENV === 'production') {
    console.warn(
      '[AdminAuth] ADMIN_AUTH_SECRET non impostata: i codici email usano SHA-256 con salt per codice. Imposta ADMIN_AUTH_SECRET per HMAC-SHA256 dedicato.'
    );
  }

  router.use((req, res, next) => {
    applyAuthSecurityHeaders(res);
    next();
  });

  async function ensureSeedAdminForEmail(normalizedEmail) {
    const existing = await store.findAdminByEmail(normalizedEmail);
    if (existing) return existing;
    if (!config.adminEmails.includes(normalizedEmail)) {
      return null;
    }
    return store.createAdmin({
      id: crypto.randomUUID(),
      email: normalizedEmail,
      display_name: 'Amministratore',
      webauthn_user_id: generateWebAuthnUserId(),
      role: 'owner',
      status: 'active',
      invited_by: null,
    });
  }

  async function issueSessionAndCookie(req, res, { adminUser, authMethod, scope = 'full', passkeyId = null }) {
    const nowMs = now();
    const rawToken = generateSessionToken();
    const tokenHash = sha256Hex(rawToken);
    const csrfToken = generateCsrfToken();

    const absoluteTtlMs =
      scope === 'passkey_setup' ? config.setupSessionTtlMs : config.sessionTtlMs;
    const idleTtlMs =
      scope === 'passkey_setup' ? config.setupSessionTtlMs : Math.min(config.sessionIdleMs, absoluteTtlMs);

    const session = await store.createSession({
      id: crypto.randomUUID(),
      admin_user_id: adminUser.id,
      token_hash: tokenHash,
      csrf_token: csrfToken,
      auth_method: authMethod,
      scope,
      passkey_id: passkeyId,
      user_agent: getUserAgent(req),
      ip_address: getClientIp(req),
      idle_expires_at: new Date(nowMs + idleTtlMs).toISOString(),
      expires_at: new Date(nowMs + absoluteTtlMs).toISOString(),
    });

    const secure = isSecureRequest(req, { forceSecure: config.forceSecureCookie });
    res.append(
      'Set-Cookie',
      buildSessionCookie(rawToken, {
        maxAgeSeconds: Math.floor(absoluteTtlMs / 1000),
        secure,
        sameSite: config.sameSite,
      })
    );

    return session;
  }

  async function isLegacyLoginEnabled() {
    if (config.legacyLoginFlag === 'off') return false;
    const activePasskeys = await store.countActivePasskeys();
    return activePasskeys === 0;
  }

  // --------------------------------------------------------------------------
  // 1. GET /session — Stato sessione + CSRF token (zero query DB se pubblico senza cookie)
  // --------------------------------------------------------------------------
  router.get('/session', async (req, res, next) => {
    try {
      const checkMethods = String(req.query?.check_methods || '') === '1';
      const resolved = await middleware.resolveSession(req);

      if (!resolved.session || !resolved.user) {
        if (resolved.hasCookie) {
          const secure = isSecureRequest(req, { forceSecure: config.forceSecureCookie });
          res.append('Set-Cookie', buildClearSessionCookie({ secure, sameSite: config.sameSite }));
        }
        if (!checkMethods) {
          return res.json({ authenticated: false });
        }

        let legacyEnabled = false;
        let activePasskeysCount = 0;
        let schemaReady = true;
        try {
          activePasskeysCount = await store.countActivePasskeys();
          legacyEnabled = config.legacyLoginFlag !== 'off' && activePasskeysCount === 0;
        } catch (err) {
          if (err instanceof AdminAuthError && err.code === 'ADMIN_AUTH_SCHEMA_NOT_READY') {
            schemaReady = false;
          } else {
            throw err;
          }
        }

        return res.json({
          authenticated: false,
          schema_ready: schemaReady,
          legacy_login_enabled: legacyEnabled,
          active_passkeys_count: activePasskeysCount,
          admin_email_configured: config.adminEmails.length > 0,
        });
      }

      const passkeys = await store.listPasskeys({
        adminUserId: resolved.user.id,
        includeRevoked: false,
      });

      return res.json({
        authenticated: true,
        scope: resolved.session.scope,
        auth_method: resolved.session.auth_method,
        requires_passkey_setup: resolved.session.scope === 'passkey_setup',
        csrf_token: resolved.session.csrf_token,
        user: formatPublicUser(resolved.user),
        session: {
          id: resolved.session.id,
          created_at: resolved.session.created_at,
          last_seen_at: resolved.session.last_seen_at,
          idle_expires_at: resolved.session.idle_expires_at,
          expires_at: resolved.session.expires_at,
        },
        user_passkeys_count: passkeys.length,
        admin_email_configured: config.adminEmails.length > 0,
      });
    } catch (err) {
      return next(err);
    }
  });

  // --------------------------------------------------------------------------
  // 2. POST /email-code/request — Richiesta codice monouso a 6 cifre (anti-enumerazione)
  // --------------------------------------------------------------------------
  router.post('/email-code/request', async (req, res, next) => {
    const startMs = now();
    const ip = getClientIp(req);
    const ua = getUserAgent(req);
    const email = normalizeEmail(req.body?.email);

    try {
      if (!isValidEmail(email)) {
        return sendAdminAuthError(res, 400, 'INVALID_EMAIL', 'Inserisci un indirizzo email valido.');
      }

      const nowMs = now();
      // Rate limit globale IP: 15/ora
      enforceRateLimit(rateLimiter, `code-req-ip-hr:${ip}`, 15, 3600_000, nowMs);
      // Rate limit per IP+email: 1/minuto e 5/ora
      enforceRateLimit(rateLimiter, `code-req-min:${ip}:${email}`, 1, 60_000, nowMs);
      enforceRateLimit(rateLimiter, `code-req-hr:${ip}:${email}`, 5, 3600_000, nowMs);

      const admin = await ensureSeedAdminForEmail(email);

      if (!admin) {
        await store.writeAuditLog({
          admin_user_id: null,
          actor_email: email,
          event_type: 'email_code_request_unknown',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { reason: 'unknown_email' },
        });
      } else if (admin.status === 'disabled') {
        await store.writeAuditLog({
          admin_user_id: admin.id,
          actor_email: admin.email,
          event_type: 'email_code_request_disabled',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { reason: 'admin_disabled' },
        });
      } else {
        const nowIso = new Date(nowMs).toISOString();
        await store.invalidateActiveLoginCodesForUser(admin.id, nowIso);

        const rawCode = generateEmailCode();
        const salt = generateCodeSalt();
        const codeHash = hashEmailCode(rawCode, salt, config.hmacSecret);
        const purpose = admin.status === 'invited' ? 'invite' : 'recovery';

        await store.createLoginCode({
          id: crypto.randomUUID(),
          admin_user_id: admin.id,
          purpose,
          code_salt: salt,
          code_hash: codeHash,
          max_attempts: config.codeMaxAttempts,
          created_ip: ip,
          expires_at: new Date(nowMs + config.codeTtlMs).toISOString(),
        });

        const delivery = await Promise.resolve(
          sendEmail({
            to: admin.email,
            code: rawCode,
            expiresMinutes: Math.round(config.codeTtlMs / 60_000),
            purpose,
            frontendUrl: getFrontendUrl(req, config),
          })
        ).catch(() => ({ sent: false, reason: 'delivery_exception' }));

        await store.writeAuditLog({
          admin_user_id: admin.id,
          actor_email: admin.email,
          event_type: 'email_code_requested',
          success: Boolean(delivery?.sent),
          ip_address: ip,
          user_agent: ua,
          detail: { purpose, sent: Boolean(delivery?.sent), reason: delivery?.reason || null },
        });
      }

      // Mitigazione timing side-channel tra email valida ed email sconosciuta
      const elapsed = Math.max(0, now() - startMs);
      const jitter = config.antiEnumerationDelayMs > 0 ? crypto.randomInt(0, 45) : 0;
      const remainingDelay = config.antiEnumerationDelayMs + jitter - elapsed;
      if (remainingDelay > 0) {
        await sleep(remainingDelay);
      }

      return res.status(200).json({
        ok: true,
        message: GENERIC_EMAIL_CODE_REQUEST_MESSAGE,
      });
    } catch (err) {
      return next(err);
    }
  });

  // --------------------------------------------------------------------------
  // 3. POST /email-code/verify — Verifica codice 6 cifre (max 5 tentativi, monouso)
  // --------------------------------------------------------------------------
  router.post('/email-code/verify', async (req, res, next) => {
    const ip = getClientIp(req);
    const ua = getUserAgent(req);
    const email = normalizeEmail(req.body?.email);
    const rawCode = String(req.body?.code ?? '').trim();

    try {
      const nowMs = now();
      enforceRateLimit(rateLimiter, `code-verify-ip:${ip}`, 30, 15 * 60_000, nowMs);

      if (!isValidEmail(email) || !/^\d{6}$/.test(rawCode)) {
        return sendAdminAuthError(res, 400, 'INVALID_INPUT', 'Inserisci email e codice a 6 cifre validi.');
      }

      const lockKey = `code-verify:${ip}:${email}`;
      enforceLockout(lockout, lockKey, nowMs);

      const nowIso = new Date(nowMs).toISOString();
      const admin = await store.findAdminByEmail(email);
      if (!admin || admin.status === 'disabled') {
        lockout.recordFailure(lockKey, nowMs);
        await store.writeAuditLog({
          admin_user_id: admin?.id || null,
          actor_email: email,
          event_type: 'email_code_failed',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { reason: admin ? 'admin_disabled' : 'unknown_email' },
        });
        return sendAdminAuthError(res, 401, 'INVALID_CODE', GENERIC_INVALID_CODE_MESSAGE);
      }

      const activeCode = await store.findLatestActiveLoginCodeForUser(admin.id, nowIso);
      if (!activeCode || activeCode.attempts >= activeCode.max_attempts) {
        lockout.recordFailure(lockKey, nowMs);
        await store.writeAuditLog({
          admin_user_id: admin.id,
          actor_email: admin.email,
          event_type: 'email_code_failed',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { reason: activeCode ? 'max_attempts_reached' : 'no_active_code' },
        });
        return sendAdminAuthError(res, 401, 'INVALID_CODE', GENERIC_INVALID_CODE_MESSAGE);
      }

      const valid = verifyEmailCodeHash(
        rawCode,
        activeCode.code_salt,
        activeCode.code_hash,
        config.hmacSecret
      );

      if (!valid) {
        const updated = await store.incrementLoginCodeAttempt(activeCode.id, nowIso);
        const penalty = lockout.recordFailure(lockKey, nowMs);
        await store.writeAuditLog({
          admin_user_id: admin.id,
          actor_email: admin.email,
          event_type: updated?.invalidated_at ? 'email_code_locked' : 'email_code_failed',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: {
            attempts: updated?.attempts ?? activeCode.attempts + 1,
            max_attempts: activeCode.max_attempts,
            invalidated: Boolean(updated?.invalidated_at),
            lockout_seconds: penalty.retryAfterSeconds,
          },
        });
        return sendAdminAuthError(res, 401, 'INVALID_CODE', GENERIC_INVALID_CODE_MESSAGE);
      }

      // Consumo atomico monouso
      const consumed = await store.markLoginCodeUsed(activeCode.id, nowIso);
      if (!consumed) {
        return sendAdminAuthError(res, 401, 'INVALID_CODE', GENERIC_INVALID_CODE_MESSAGE);
      }

      lockout.reset(lockKey);

      let activeAdmin = admin;
      if (admin.status === 'invited') {
        activeAdmin = (await store.activateAdmin(admin.id, nowIso)) || admin;
      }

      // Scelta di sicurezza: di default il codice email apre una sessione breve limitata
      // (scope = 'passkey_setup', 15 min) che abilita solo la registrazione di una Passkey.
      // Appena la Passkey viene registrata la sessione viene ruotata e promossa a 'full'.
      const scope = config.allowFullSessionFromEmailCode ? 'full' : 'passkey_setup';
      const session = await issueSessionAndCookie(req, res, {
        adminUser: activeAdmin,
        authMethod: 'email_code',
        scope,
      });

      if (scope === 'full') {
        await store.touchAdminLastLogin(activeAdmin.id, nowIso);
      }

      await store.writeAuditLog({
        admin_user_id: activeAdmin.id,
        actor_email: activeAdmin.email,
        event_type: 'email_code_verified',
        success: true,
        ip_address: ip,
        user_agent: ua,
        detail: { purpose: activeCode.purpose, scope },
      });

      return res.json({
        ok: true,
        scope,
        requires_passkey_setup: scope === 'passkey_setup',
        csrf_token: session.csrf_token,
        user: formatPublicUser(activeAdmin),
      });
    } catch (err) {
      return next(err);
    }
  });

  // --------------------------------------------------------------------------
  // 4. POST /passkey/login/options — Challenge monouso per login Passkey
  // --------------------------------------------------------------------------
  router.post('/passkey/login/options', async (req, res, next) => {
    const ip = getClientIp(req);
    try {
      const nowMs = now();
      enforceRateLimit(rateLimiter, `pk-login-opt:${ip}`, 30, 60_000, nowMs);

      let allowCredentials;
      const email = normalizeEmail(req.body?.email);
      if (email && isValidEmail(email)) {
        const admin = await store.findAdminByEmail(email);
        if (admin && admin.status !== 'disabled') {
          const passkeys = await store.listPasskeys({
            adminUserId: admin.id,
            includeRevoked: false,
          });
          if (passkeys.length > 0) {
            allowCredentials = passkeys.map((pk) => ({
              id: pk.credential_id,
              transports: Array.isArray(pk.transports) && pk.transports.length > 0 ? pk.transports : undefined,
            }));
          }
        }
      }

      const options = await webauthn.generateAuthenticationOptions({
        rpID: config.rpID,
        userVerification: 'required',
        ...(allowCredentials ? { allowCredentials } : {}),
      });

      const challengeId = crypto.randomUUID();
      await store.createChallenge({
        id: challengeId,
        challenge_hash: sha256Hex(options.challenge),
        purpose: 'authentication',
        admin_user_id: null,
        ip_address: ip,
        expires_at: new Date(nowMs + config.challengeTtlMs).toISOString(),
      });

      return res.json({
        challenge_id: challengeId,
        options,
      });
    } catch (err) {
      return next(err);
    }
  });

  // --------------------------------------------------------------------------
  // 5. POST /passkey/login/verify — Verifica firma WebAuthn, RP ID, origin e counter anti-clone
  // --------------------------------------------------------------------------
  router.post('/passkey/login/verify', async (req, res, next) => {
    const ip = getClientIp(req);
    const ua = getUserAgent(req);

    try {
      const nowMs = now();
      enforceRateLimit(rateLimiter, `pk-login-ver:${ip}`, 20, 60_000, nowMs);
      enforceLockout(lockout, `pk-login:${ip}`, nowMs);

      const challengeId = typeof req.body?.challenge_id === 'string' ? req.body.challenge_id.trim() : '';
      const response = req.body?.response;

      if (!challengeId || !response || typeof response !== 'object' || typeof response.id !== 'string') {
        return sendAdminAuthError(res, 400, 'INVALID_PAYLOAD', 'Risposta Passkey non valida.');
      }

      const nowIso = new Date(nowMs).toISOString();
      const challengeRow = await store.consumeChallenge({
        id: challengeId,
        purpose: 'authentication',
        nowIso,
      });

      if (!challengeRow) {
        lockout.recordFailure(`pk-login:${ip}`, nowMs);
        await store.writeAuditLog({
          event_type: 'passkey_login_failed',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { reason: 'challenge_invalid_or_expired' },
        });
        return sendAdminAuthError(res, 401, 'CHALLENGE_INVALID', 'Richiesta scaduta o non valida. Riprova.');
      }

      const passkey = await store.findActivePasskeyByCredentialId(response.id);
      if (!passkey) {
        lockout.recordFailure(`pk-login:${ip}`, nowMs);
        await store.writeAuditLog({
          event_type: 'passkey_login_failed',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { reason: 'credential_unknown_or_revoked' },
        });
        return sendAdminAuthError(res, 401, 'UNAUTHORIZED', 'Passkey non riconosciuta o revocata.');
      }

      const admin = await store.findAdminById(passkey.admin_user_id);
      if (!admin || admin.status === 'disabled') {
        lockout.recordFailure(`pk-login:${ip}`, nowMs);
        await store.writeAuditLog({
          admin_user_id: passkey.admin_user_id,
          actor_email: admin?.email || null,
          event_type: 'passkey_login_failed',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { reason: 'admin_disabled', passkey_id: passkey.id },
        });
        return sendAdminAuthError(res, 401, 'UNAUTHORIZED', 'Account amministratore non attivo.');
      }

      const storedCounter = Number(passkey.counter || 0);
      let verification;
      try {
        verification = await webauthn.verifyAuthenticationResponse({
          response,
          expectedChallenge: (receivedChallenge) =>
            timingSafeEqualStrings(sha256Hex(receivedChallenge), challengeRow.challenge_hash),
          expectedOrigin: config.webauthnOrigins,
          expectedRPID: config.rpID,
          requireUserVerification: true,
          credential: {
            id: passkey.credential_id,
            publicKey: new Uint8Array(Buffer.from(passkey.public_key, 'base64url')),
            counter: storedCounter,
            transports: Array.isArray(passkey.transports) ? passkey.transports : [],
          },
        });
      } catch (verifyErr) {
        const msg = String(verifyErr?.message || '');
        const isCounterAnomaly = /counter/i.test(msg);
        lockout.recordFailure(`pk-login:${ip}`, nowMs);
        await store.writeAuditLog({
          admin_user_id: admin.id,
          actor_email: admin.email,
          event_type: isCounterAnomaly ? 'passkey_clone_suspected' : 'passkey_login_failed',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: {
            passkey_id: passkey.id,
            stored_counter: storedCounter,
            reason: isCounterAnomaly ? 'counter_did_not_advance' : 'verification_error',
          },
        });
        if (isCounterAnomaly) {
          return sendAdminAuthError(
            res,
            401,
            'PASSKEY_COUNTER_ANOMALY',
            'Anomalia di sicurezza rilevata sulla passkey (possibile clonazione). Accesso rifiutato.'
          );
        }
        return sendAdminAuthError(res, 401, 'UNAUTHORIZED', 'Verifica Passkey non riuscita.');
      }

      if (!verification?.verified) {
        lockout.recordFailure(`pk-login:${ip}`, nowMs);
        await store.writeAuditLog({
          admin_user_id: admin.id,
          actor_email: admin.email,
          event_type: 'passkey_login_failed',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { passkey_id: passkey.id, reason: 'signature_not_verified' },
        });
        return sendAdminAuthError(res, 401, 'UNAUTHORIZED', 'Verifica Passkey non riuscita.');
      }

      // Controllo anti-clone esplicito sul counter anche in difesa in profondità
      const newCounter = Number(verification.authenticationInfo?.newCounter ?? 0);
      if ((newCounter > 0 || storedCounter > 0) && newCounter <= storedCounter) {
        lockout.recordFailure(`pk-login:${ip}`, nowMs);
        await store.writeAuditLog({
          admin_user_id: admin.id,
          actor_email: admin.email,
          event_type: 'passkey_clone_suspected',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: {
            passkey_id: passkey.id,
            stored_counter: storedCounter,
            received_counter: newCounter,
          },
        });
        return sendAdminAuthError(
          res,
          401,
          'PASSKEY_COUNTER_ANOMALY',
          'Anomalia di sicurezza rilevata sulla passkey (possibile clonazione). Accesso rifiutato.'
        );
      }

      await store.updatePasskeyCounterAndLastUsed(passkey.id, newCounter, nowIso);
      await store.touchAdminLastLogin(admin.id, nowIso);
      lockout.reset(`pk-login:${ip}`);

      const session = await issueSessionAndCookie(req, res, {
        adminUser: admin,
        authMethod: 'passkey',
        scope: 'full',
        passkeyId: passkey.id,
      });

      await store.writeAuditLog({
        admin_user_id: admin.id,
        actor_email: admin.email,
        event_type: 'passkey_login_success',
        success: true,
        ip_address: ip,
        user_agent: ua,
        detail: { passkey_id: passkey.id, device_name: passkey.device_name, new_counter: newCounter },
      });

      return res.json({
        ok: true,
        scope: 'full',
        csrf_token: session.csrf_token,
        user: formatPublicUser(admin),
      });
    } catch (err) {
      return next(err);
    }
  });

  // --------------------------------------------------------------------------
  // 6. POST /passkey/register/options — Avvio registrazione Passkey (sessione full o passkey_setup)
  // --------------------------------------------------------------------------
  router.post(
    '/passkey/register/options',
    middleware.requireAdmin({ allowedScopes: ['full', 'passkey_setup'], checkCsrf: true }),
    async (req, res, next) => {
      const ip = getClientIp(req);
      try {
        const nowMs = now();
        enforceRateLimit(rateLimiter, `pk-reg-opt:${req.adminUser.id}`, 15, 60_000, nowMs);

        const existingPasskeys = await store.listPasskeys({
          adminUserId: req.adminUser.id,
          includeRevoked: false,
        });

        const excludeCredentials = existingPasskeys.map((pk) => ({
          id: pk.credential_id,
          transports: Array.isArray(pk.transports) && pk.transports.length > 0 ? pk.transports : undefined,
        }));

        const options = await webauthn.generateRegistrationOptions({
          rpName: config.rpName,
          rpID: config.rpID,
          userID: new Uint8Array(Buffer.from(req.adminUser.webauthn_user_id, 'base64url')),
          userName: req.adminUser.email,
          userDisplayName: req.adminUser.display_name || req.adminUser.email,
          attestationType: 'none',
          excludeCredentials,
          authenticatorSelection: {
            residentKey: 'required',
            requireResidentKey: true,
            userVerification: 'required',
          },
        });

        const challengeId = crypto.randomUUID();
        await store.createChallenge({
          id: challengeId,
          challenge_hash: sha256Hex(options.challenge),
          purpose: 'registration',
          admin_user_id: req.adminUser.id,
          ip_address: ip,
          expires_at: new Date(nowMs + config.challengeTtlMs).toISOString(),
        });

        return res.json({
          challenge_id: challengeId,
          options,
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // 7. POST /passkey/register/verify — Salvataggio Passkey + upgrade sessione se passkey_setup
  // --------------------------------------------------------------------------
  router.post(
    '/passkey/register/verify',
    middleware.requireAdmin({ allowedScopes: ['full', 'passkey_setup'], checkCsrf: true }),
    async (req, res, next) => {
      const ip = getClientIp(req);
      const ua = getUserAgent(req);

      try {
        const nowMs = now();
        enforceRateLimit(rateLimiter, `pk-reg-ver:${req.adminUser.id}`, 15, 60_000, nowMs);

        const challengeId = typeof req.body?.challenge_id === 'string' ? req.body.challenge_id.trim() : '';
        const response = req.body?.response;
        const requestedName = typeof req.body?.device_name === 'string' ? req.body.device_name.trim().slice(0, 80) : '';

        if (!challengeId || !response || typeof response !== 'object') {
          return sendAdminAuthError(res, 400, 'INVALID_PAYLOAD', 'Dati di registrazione Passkey non validi.');
        }

        const nowIso = new Date(nowMs).toISOString();
        const challengeRow = await store.consumeChallenge({
          id: challengeId,
          purpose: 'registration',
          admin_user_id: req.adminUser.id,
          nowIso,
        });

        if (!challengeRow) {
          await store.writeAuditLog({
            admin_user_id: req.adminUser.id,
            actor_email: req.adminUser.email,
            event_type: 'passkey_register_failed',
            success: false,
            ip_address: ip,
            user_agent: ua,
            detail: { reason: 'challenge_invalid_or_expired' },
          });
          return sendAdminAuthError(res, 400, 'CHALLENGE_INVALID', 'Richiesta di registrazione scaduta. Riprova.');
        }

        let verification;
        try {
          verification = await webauthn.verifyRegistrationResponse({
            response,
            expectedChallenge: (receivedChallenge) =>
              timingSafeEqualStrings(sha256Hex(receivedChallenge), challengeRow.challenge_hash),
            expectedOrigin: config.webauthnOrigins,
            expectedRPID: config.rpID,
            requireUserVerification: true,
          });
        } catch {
          await store.writeAuditLog({
            admin_user_id: req.adminUser.id,
            actor_email: req.adminUser.email,
            event_type: 'passkey_register_failed',
            success: false,
            ip_address: ip,
            user_agent: ua,
            detail: { reason: 'attestation_verification_failed' },
          });
          return sendAdminAuthError(res, 400, 'REGISTRATION_FAILED', 'Impossibile verificare la Passkey.');
        }

        if (!verification?.verified || !verification.registrationInfo?.credential) {
          return sendAdminAuthError(res, 400, 'REGISTRATION_FAILED', 'Registrazione Passkey non verificata.');
        }

        const info = verification.registrationInfo;
        const cred = info.credential;
        const existingCred = await store.findActivePasskeyByCredentialId(cred.id);
        if (existingCred) {
          return sendAdminAuthError(res, 409, 'PASSKEY_ALREADY_REGISTERED', 'Questa Passkey è già registrata.');
        }

        const transports = Array.isArray(cred.transports)
          ? cred.transports
          : Array.isArray(response?.response?.transports)
            ? response.response.transports
            : [];

        const deviceName = requestedName || inferDeviceNameFromUserAgent(ua);
        const publicKeyB64Url = Buffer.from(cred.publicKey).toString('base64url');

        const createdPasskey = await store.createPasskey({
          id: crypto.randomUUID(),
          admin_user_id: req.adminUser.id,
          credential_id: cred.id,
          public_key: publicKeyB64Url,
          counter: Number(cred.counter || 0),
          transports,
          device_name: deviceName,
          device_type: info.credentialDeviceType || null,
          backed_up: Boolean(info.credentialBackedUp),
          aaguid: info.aaguid || null,
        });

        await store.writeAuditLog({
          admin_user_id: req.adminUser.id,
          actor_email: req.adminUser.email,
          event_type: 'passkey_registered',
          success: true,
          ip_address: ip,
          user_agent: ua,
          detail: {
            passkey_id: createdPasskey.id,
            device_name: createdPasskey.device_name,
            device_type: createdPasskey.device_type,
            backed_up: createdPasskey.backed_up,
          },
        });

        // Se la sessione era limitata ('passkey_setup'), ruota e promuove a sessione piena ('full')
        if (req.adminSession.scope === 'passkey_setup') {
          await store.revokeSession(req.adminSession.id, nowIso);
          await store.touchAdminLastLogin(req.adminUser.id, nowIso);
          const upgradedSession = await issueSessionAndCookie(req, res, {
            adminUser: req.adminUser,
            authMethod: 'passkey',
            scope: 'full',
            passkeyId: createdPasskey.id,
          });

          return res.status(201).json({
            ok: true,
            passkey: createdPasskey,
            upgraded_to_full_session: true,
            scope: 'full',
            csrf_token: upgradedSession.csrf_token,
            user: formatPublicUser(req.adminUser),
          });
        }

        return res.status(201).json({
          ok: true,
          passkey: createdPasskey,
          upgraded_to_full_session: false,
          scope: req.adminSession.scope,
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // 8. POST /login — Transizione legacy password (attivo SOLO con 0 passkey e flag != 'off')
  //    Non restituisce MAI ADMIN_API_TOKEN: rilascia una sessione cookie httpOnly.
  // --------------------------------------------------------------------------
  router.post('/login', async (req, res, next) => {
    const ip = getClientIp(req);
    const ua = getUserAgent(req);

    try {
      const nowMs = now();
      enforceRateLimit(rateLimiter, `legacy-login:${ip}`, 10, 15 * 60_000, nowMs);
      enforceLockout(lockout, `legacy-login:${ip}`, nowMs);

      const legacyEnabled = await isLegacyLoginEnabled();
      if (!legacyEnabled) {
        await store.writeAuditLog({
          event_type: 'legacy_login_blocked',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { flag: config.legacyLoginFlag },
        });
        return sendAdminAuthError(
          res,
          403,
          'LEGACY_LOGIN_DISABLED',
          'Accesso con password disattivato. Usa una Passkey oppure richiedi un codice email.'
        );
      }

      const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!username || !password) {
        return sendAdminAuthError(res, 400, 'INVALID_CREDENTIALS', 'Credenziali non valide.');
      }

      const legacyUser = await store.findLegacyUserByUsername(username);
      const validPassword =
        Boolean(legacyUser) &&
        typeof legacyUser.password_hash === 'string' &&
        timingSafeEqualStrings(password, legacyUser.password_hash);

      if (!validPassword) {
        lockout.recordFailure(`legacy-login:${ip}`, nowMs);
        await store.writeAuditLog({
          actor_email: username,
          event_type: 'legacy_login_failed',
          success: false,
          ip_address: ip,
          user_agent: ua,
          detail: { reason: 'invalid_credentials' },
        });
        return sendAdminAuthError(res, 401, 'INVALID_CREDENTIALS', 'Credenziali non valide.');
      }

      lockout.reset(`legacy-login:${ip}`);

      const primaryEmail =
        config.adminEmails[0] || `legacy-${username.toLowerCase().replace(/[^a-z0-9._-]/g, '')}@local.invalid`;
      let adminUser = await store.findAdminByEmail(primaryEmail);
      if (!adminUser) {
        adminUser = await store.createAdmin({
          id: crypto.randomUUID(),
          email: primaryEmail,
          display_name: legacyUser.username,
          webauthn_user_id: generateWebAuthnUserId(),
          role: 'owner',
          status: 'active',
          invited_by: null,
        });
      }

      const nowIso = new Date(nowMs).toISOString();
      await store.touchAdminLastLogin(adminUser.id, nowIso);
      const session = await issueSessionAndCookie(req, res, {
        adminUser,
        authMethod: 'legacy_password',
        scope: 'full',
      });

      await store.writeAuditLog({
        admin_user_id: adminUser.id,
        actor_email: adminUser.email,
        event_type: 'legacy_login_success',
        success: true,
        ip_address: ip,
        user_agent: ua,
        detail: { note: 'transition_password_login' },
      });

      // IMPORTANTE: non restituisce MAI ADMIN_API_TOKEN o token statici al client
      return res.json({
        success: true,
        scope: 'full',
        csrf_token: session.csrf_token,
        passkey_recommended: true,
        user: {
          ...formatPublicUser(adminUser),
          username: legacyUser.username,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  // --------------------------------------------------------------------------
  // 9. POST /logout — Revoca sessione corrente e pulizia cookie
  // --------------------------------------------------------------------------
  router.post('/logout', async (req, res, next) => {
    const ip = getClientIp(req);
    const ua = getUserAgent(req);

    try {
      const resolved = await middleware.resolveSession(req);
      if (resolved.session && resolved.user) {
        const csrfCheck = verifyCsrfForSessionRequest(req, resolved.session, config.allowedOrigins);
        if (!csrfCheck.ok) {
          return sendAdminAuthError(
            res,
            403,
            'CSRF_INVALID',
            'Verifica di sicurezza CSRF non superata.'
          );
        }

        const nowIso = new Date(now()).toISOString();
        await store.revokeSession(resolved.session.id, nowIso);
        await store.writeAuditLog({
          admin_user_id: resolved.user.id,
          actor_email: resolved.user.email,
          event_type: 'logout',
          success: true,
          ip_address: ip,
          user_agent: ua,
          detail: { session_id: resolved.session.id },
        });
      } else {
        const cookies = parseCookies(req);
        if (cookies[SESSION_COOKIE_NAME]) {
          await store.revokeSessionByTokenHash(
            sha256Hex(cookies[SESSION_COOKIE_NAME]),
            new Date(now()).toISOString()
          ).catch(() => {});
        }
      }

      const secure = isSecureRequest(req, { forceSecure: config.forceSecureCookie });
      res.append('Set-Cookie', buildClearSessionCookie({ secure, sameSite: config.sameSite }));
      return res.json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  // --------------------------------------------------------------------------
  // 10. GESTIONE SICUREZZA & ACCESSI (solo sessione piena + CSRF su mutazioni)
  // --------------------------------------------------------------------------
  const requireFullAdmin = middleware.requireAdmin({ allowedScopes: ['full'], checkCsrf: true });

  router.get('/security/overview', requireFullAdmin, async (req, res, next) => {
    try {
      const nowIso = new Date(now()).toISOString();
      const auditLimit = Math.min(Math.max(Number(req.query?.audit_limit) || 40, 1), 150);

      const [admins, passkeys, sessions, audit, activePasskeysCount] = await Promise.all([
        store.listAdmins(nowIso),
        store.listPasskeys({ includeRevoked: false }),
        store.listActiveSessions(nowIso),
        store.listAuditLogs({ limit: auditLimit }),
        store.countActivePasskeys(),
      ]);

      return res.json({
        current_user: formatPublicUser(req.adminUser),
        current_session_id: req.adminSession.id,
        admins,
        passkeys,
        sessions: sessions.map((s) => ({
          ...s,
          is_current: s.id === req.adminSession.id,
        })),
        audit,
        policy: {
          legacy_login_enabled: config.legacyLoginFlag !== 'off' && activePasskeysCount === 0,
          legacy_login_flag: config.legacyLoginFlag,
          active_passkeys_count: activePasskeysCount,
          rp_id: config.rpID,
          admin_email_configured: config.adminEmails.length > 0,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/admins/invite', requireFullAdmin, async (req, res, next) => {
    const ip = getClientIp(req);
    const ua = getUserAgent(req);

    try {
      const nowMs = now();
      enforceRateLimit(rateLimiter, `invite:${req.adminUser.id}`, 10, 3600_000, nowMs);

      const email = normalizeEmail(req.body?.email);
      const displayName =
        typeof req.body?.display_name === 'string' ? req.body.display_name.trim().slice(0, 80) : null;

      if (!isValidEmail(email)) {
        return sendAdminAuthError(res, 400, 'INVALID_EMAIL', 'Inserisci un indirizzo email valido.');
      }

      const nowIso = new Date(nowMs).toISOString();
      let target = await store.findAdminByEmail(email);

      if (target && target.status === 'active') {
        return sendAdminAuthError(
          res,
          409,
          'ADMIN_ALREADY_EXISTS',
          'Questo indirizzo email è già registrato come amministratore attivo.'
        );
      }

      if (target && target.status === 'disabled') {
        target = await store.updateAdminStatus(target.id, 'invited', null);
      } else if (!target) {
        target = await store.createAdmin({
          id: crypto.randomUUID(),
          email,
          display_name: displayName || null,
          webauthn_user_id: generateWebAuthnUserId(),
          role: 'admin',
          status: 'invited',
          invited_by: req.adminUser.id,
        });
      }

      await store.invalidateActiveLoginCodesForUser(target.id, nowIso);
      const rawCode = generateEmailCode();
      const salt = generateCodeSalt();
      const codeHash = hashEmailCode(rawCode, salt, config.hmacSecret);

      await store.createLoginCode({
        id: crypto.randomUUID(),
        admin_user_id: target.id,
        purpose: 'invite',
        code_salt: salt,
        code_hash: codeHash,
        max_attempts: config.codeMaxAttempts,
        created_ip: ip,
        expires_at: new Date(nowMs + config.codeTtlMs).toISOString(),
      });

      const delivery = await Promise.resolve(
        sendEmail({
          to: target.email,
          code: rawCode,
          expiresMinutes: Math.round(config.codeTtlMs / 60_000),
          purpose: 'invite',
          invitedByEmail: req.adminUser.email,
          frontendUrl: getFrontendUrl(req, config),
        })
      ).catch(() => ({ sent: false, reason: 'delivery_exception' }));

      await store.writeAuditLog({
        admin_user_id: req.adminUser.id,
        actor_email: req.adminUser.email,
        event_type: 'admin_invited',
        success: true,
        ip_address: ip,
        user_agent: ua,
        detail: {
          invited_admin_id: target.id,
          invited_email: target.email,
          email_sent: Boolean(delivery?.sent),
        },
      });

      return res.status(201).json({
        ok: true,
        admin: formatPublicUser(target),
        email_sent: Boolean(delivery?.sent),
        email_warning: delivery?.sent
          ? null
          : 'Amministratore creato, ma l\'invio email non è riuscito. Verifica EMAIL_USER/EMAIL_PASS.',
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/admins/:id/disable', requireFullAdmin, async (req, res, next) => {
    const ip = getClientIp(req);
    const ua = getUserAgent(req);

    try {
      const targetId = String(req.params.id || '').trim();
      if (!targetId) {
        return sendAdminAuthError(res, 404, 'NOT_FOUND', 'Amministratore non trovato.');
      }
      if (targetId === req.adminUser.id) {
        return sendAdminAuthError(
          res,
          400,
          'CANNOT_DISABLE_SELF',
          'Non puoi disabilitare il tuo stesso account amministratore.'
        );
      }

      const target = await store.findAdminById(targetId);
      if (!target) {
        return sendAdminAuthError(res, 404, 'NOT_FOUND', 'Amministratore non trovato.');
      }

      if (target.role === 'owner' && req.adminUser.role !== 'owner') {
        return sendAdminAuthError(
          res,
          403,
          'FORBIDDEN',
          'Solo un amministratore proprietario può gestire un account owner.'
        );
      }

      const nowIso = new Date(now()).toISOString();
      const updated = await store.updateAdminStatus(target.id, 'disabled', nowIso);
      const revokedSessions = await store.revokeAllSessionsForUser(target.id, nowIso);
      const revokedPasskeys = await store.revokeAllPasskeysForUser(target.id, req.adminUser.id, nowIso);
      await store.invalidateActiveLoginCodesForUser(target.id, nowIso);

      await store.writeAuditLog({
        admin_user_id: req.adminUser.id,
        actor_email: req.adminUser.email,
        event_type: 'admin_disabled',
        success: true,
        ip_address: ip,
        user_agent: ua,
        detail: {
          target_admin_id: target.id,
          target_email: target.email,
          revoked_sessions: revokedSessions,
          revoked_passkeys: revokedPasskeys,
        },
      });

      return res.json({
        ok: true,
        admin: formatPublicUser(updated),
        revoked_sessions: revokedSessions,
        revoked_passkeys: revokedPasskeys,
      });
    } catch (err) {
      return next(err);
    }
  });

  async function handleRevokePasskey(req, res, next) {
    const ip = getClientIp(req);
    const ua = getUserAgent(req);

    try {
      const passkeyId = String(req.params.id || '').trim();
      if (!passkeyId) {
        return sendAdminAuthError(res, 404, 'NOT_FOUND', 'Passkey non trovata.');
      }

      const existing = await store.findPasskeyById(passkeyId);
      if (!existing || existing.revoked_at) {
        return sendAdminAuthError(res, 404, 'NOT_FOUND', 'Passkey non trovata o già revocata.');
      }

      const nowIso = new Date(now()).toISOString();
      const revoked = await store.revokePasskey(passkeyId, req.adminUser.id, nowIso);
      if (!revoked) {
        return sendAdminAuthError(res, 404, 'NOT_FOUND', 'Passkey non trovata.');
      }

      const remainingForOwner = await store.listPasskeys({
        adminUserId: existing.admin_user_id,
        includeRevoked: false,
      });

      await store.writeAuditLog({
        admin_user_id: req.adminUser.id,
        actor_email: req.adminUser.email,
        event_type: 'passkey_revoked',
        success: true,
        ip_address: ip,
        user_agent: ua,
        detail: {
          passkey_id: revoked.id,
          passkey_owner_id: revoked.admin_user_id,
          device_name: revoked.device_name,
        },
      });

      return res.json({
        ok: true,
        revoked,
        remaining_passkeys_for_user: remainingForOwner.length,
      });
    } catch (err) {
      return next(err);
    }
  }

  router.delete('/passkeys/:id', requireFullAdmin, handleRevokePasskey);
  router.post('/passkeys/:id/revoke', requireFullAdmin, handleRevokePasskey);

  async function handleRevokeSession(req, res, next) {
    const ip = getClientIp(req);
    const ua = getUserAgent(req);

    try {
      const sessionId = String(req.params.id || '').trim();
      if (!sessionId) {
        return sendAdminAuthError(res, 404, 'NOT_FOUND', 'Sessione non trovata.');
      }

      const nowIso = new Date(now()).toISOString();
      const revoked = await store.revokeSession(sessionId, nowIso);
      if (!revoked) {
        return sendAdminAuthError(res, 404, 'NOT_FOUND', 'Sessione non trovata o già revocata.');
      }

      const revokedCurrent = revoked.id === req.adminSession.id;
      if (revokedCurrent) {
        const secure = isSecureRequest(req, { forceSecure: config.forceSecureCookie });
        res.append('Set-Cookie', buildClearSessionCookie({ secure, sameSite: config.sameSite }));
      }

      await store.writeAuditLog({
        admin_user_id: req.adminUser.id,
        actor_email: req.adminUser.email,
        event_type: 'session_revoked',
        success: true,
        ip_address: ip,
        user_agent: ua,
        detail: { revoked_session_id: revoked.id, revoked_current: revokedCurrent },
      });

      return res.json({
        ok: true,
        revoked,
        revoked_current: revokedCurrent,
      });
    } catch (err) {
      return next(err);
    }
  }

  router.delete('/sessions/:id', requireFullAdmin, handleRevokeSession);
  router.post('/sessions/:id/revoke', requireFullAdmin, handleRevokeSession);

  router.post('/sessions/revoke-all', requireFullAdmin, async (req, res, next) => {
    const ip = getClientIp(req);
    const ua = getUserAgent(req);

    try {
      const keepCurrent = req.body?.keep_current !== false;
      const nowIso = new Date(now()).toISOString();
      const revokedCount = await store.revokeAllSessions(nowIso, {
        exceptSessionId: keepCurrent ? req.adminSession.id : null,
      });

      if (!keepCurrent) {
        const secure = isSecureRequest(req, { forceSecure: config.forceSecureCookie });
        res.append('Set-Cookie', buildClearSessionCookie({ secure, sameSite: config.sameSite }));
      }

      await store.writeAuditLog({
        admin_user_id: req.adminUser.id,
        actor_email: req.adminUser.email,
        event_type: 'sessions_revoked_all',
        success: true,
        ip_address: ip,
        user_agent: ua,
        detail: { keep_current: keepCurrent, revoked_count: revokedCount },
      });

      return res.json({
        ok: true,
        revoked_count: revokedCount,
        revoked_current: !keepCurrent,
      });
    } catch (err) {
      return next(err);
    }
  });

  // Fallback 404 JSON
  router.use((req, res) => {
    return sendAdminAuthError(res, 404, 'NOT_FOUND', 'Endpoint di autenticazione non trovato.');
  });

  // Error handler uniforme (mai stack/segreti in risposta)
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err instanceof AdminAuthError) {
      return sendAdminAuthError(res, err.status, err.code, err.message, err.details, err.headers);
    }
    if (err && err.type === 'entity.parse.failed') {
      return sendAdminAuthError(res, 400, 'INVALID_JSON', 'Corpo JSON non valido.');
    }
    console.error('[AdminAuth Error]', err?.message || err);
    return sendAdminAuthError(res, 500, 'INTERNAL_ERROR', 'Errore interno del server.');
  });

  return router;
}
