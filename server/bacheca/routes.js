import crypto from 'node:crypto';
import express from 'express';
import {
  MANDATORY_YELLOW_CATEGORIES,
  buildEffectivePermissionSummary,
  evaluateEffectivePermission,
  validatePermissionRules,
} from './permissions.js';
import {
  BachecaError,
  DEFAULT_LIMITS,
  DEFAULT_MUSE_SCOPES,
  KEY_PREFIX,
  RateLimiter,
  applyBachecaSecurityHeaders,
  canonicalJson,
  detectSecrets,
  extractBearerToken,
  generateApiKey,
  generateSignalToken,
  getClientIp,
  sendBachecaError,
  sha256Hex,
  timingSafeEqualStrings,
} from './security.js';
import {
  SIGNAL_TOKEN_RE,
  SLUG_RE,
  UUID_RE,
  VALID_STATUSES,
  assertAllowedKeys,
  assertNoSenderField,
  assertPlainObject,
  optionalPlainObject,
  optionalPositiveInt,
  readIdempotencyHeader,
  requireCategory,
  requireNonEmptyString,
  requireSlug,
  validateScopes,
} from './validation.js';

function parsePositiveConfigInt(envVal, fallback) {
  if (envVal === undefined || envVal === null || String(envVal).trim() === '') {
    return fallback;
  }
  const n = Number(envVal);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function resolveConfig(overrides = {}) {
  return {
    rateLimitSendPerHour:
      overrides.rateLimitSendPerHour ??
      parsePositiveConfigInt(process.env.BACHECA_RATE_LIMIT_SEND_PER_HOUR, DEFAULT_LIMITS.rateLimitSendPerHour),
    rateLimitReadPerHour:
      overrides.rateLimitReadPerHour ??
      parsePositiveConfigInt(process.env.BACHECA_RATE_LIMIT_READ_PER_HOUR, DEFAULT_LIMITS.rateLimitReadPerHour),
    rateLimitSignalPerMinute:
      overrides.rateLimitSignalPerMinute ??
      parsePositiveConfigInt(process.env.BACHECA_RATE_LIMIT_SIGNAL_PER_MINUTE, DEFAULT_LIMITS.rateLimitSignalPerMinute),
    rateLimitAdminPerMinute:
      overrides.rateLimitAdminPerMinute ??
      parsePositiveConfigInt(process.env.BACHECA_RATE_LIMIT_ADMIN_PER_MINUTE, DEFAULT_LIMITS.rateLimitAdminPerMinute),
    maxBodyBytes:
      overrides.maxBodyBytes ??
      parsePositiveConfigInt(process.env.BACHECA_MAX_BODY_BYTES, DEFAULT_LIMITS.maxBodyBytes),
    maxPayloadBytes:
      overrides.maxPayloadBytes ??
      parsePositiveConfigInt(process.env.BACHECA_MAX_PAYLOAD_BYTES, DEFAULT_LIMITS.maxPayloadBytes),
    maxMessagesPerThread:
      overrides.maxMessagesPerThread ??
      parsePositiveConfigInt(process.env.BACHECA_MAX_MESSAGES_PER_THREAD, DEFAULT_LIMITS.maxMessagesPerThread),
    maxActiveKeysPerParticipant:
      overrides.maxActiveKeysPerParticipant ??
      parsePositiveConfigInt(
        process.env.BACHECA_MAX_ACTIVE_KEYS_PER_PARTICIPANT,
        DEFAULT_LIMITS.maxActiveKeysPerParticipant
      ),
  };
}

function checkRateLimit(rateLimiter, bucket, limit, windowMs, nowMs) {
  const result = rateLimiter.check(bucket, limit, windowMs, nowMs);
  if (!result.allowed) {
    throw new BachecaError(
      429,
      'RATE_LIMIT_EXCEEDED',
      'Rate limit exceeded; retry later',
      { retry_after_seconds: result.retryAfterSeconds },
      { 'Retry-After': String(result.retryAfterSeconds) }
    );
  }
}

function requireScope(req, scope) {
  const auth = req.bachecaAuth;
  if (!auth) {
    throw new BachecaError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  if (!Array.isArray(auth.key.scopes) || !auth.key.scopes.includes(scope)) {
    throw new BachecaError(403, 'FORBIDDEN', `Missing required scope: ${scope}`, {
      required_scope: scope,
    });
  }
}

function formatPermissionsState(form, nowDate) {
  const reconfirmExpired = Boolean(
    form.reconfirm_due_at && nowDate.getTime() > Date.parse(form.reconfirm_due_at)
  );
  return {
    ...form,
    is_active: Boolean(form.accepted_by_owner && !reconfirmExpired),
    reconfirm_expired: reconfirmExpired,
    mandatory_yellow_categories: MANDATORY_YELLOW_CATEGORIES,
    effective_defaults: buildEffectivePermissionSummary(form, nowDate),
  };
}

/**
 * Router Express isolato per il modulo privato Bacheca tra Muse (/api/bacheca).
 */
export function createBachecaRouter({
  store,
  adminToken,
  authenticateAdminSession,
  config: configOverrides,
  now = Date.now,
} = {}) {
  const limits = resolveConfig(configOverrides);
  const rateLimiter = new RateLimiter();
  const router = express.Router();
  const scopedJsonParser = express.json({ limit: limits.maxBodyBytes });

  // Security headers su tutte le risposte bacheca
  router.use((req, res, next) => {
    applyBachecaSecurityHeaders(res);
    next();
  });

  // Limite payload JSON specifico per bacheca (64 KB default), anche se server/index.js usa 25 MB globale
  router.use((req, res, next) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > limits.maxBodyBytes) {
      return sendBachecaError(
        res,
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds ${limits.maxBodyBytes} bytes`
      );
    }

    if (req._body) {
      if (req.body !== undefined) {
        const serializedSize = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
        if (serializedSize > limits.maxBodyBytes) {
          return sendBachecaError(
            res,
            413,
            'PAYLOAD_TOO_LARGE',
            `Request body exceeds ${limits.maxBodyBytes} bytes`
          );
        }
      }
      return next();
    }

    return scopedJsonParser(req, res, next);
  });

  // --------------------------------------------------------------------------
  // 1. ENDPOINT PUBBLICI (health + segnale)
  // --------------------------------------------------------------------------

  router.get('/health', async (req, res, next) => {
    try {
      await store.healthCheck();
      return res.json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  // Segnale pubblico senza dati e senza log di contenuto: solo {"version": N}
  router.get('/signal/:signal_token', async (req, res, next) => {
    try {
      checkRateLimit(
        rateLimiter,
        `signal:${getClientIp(req)}`,
        limits.rateLimitSignalPerMinute,
        60_000,
        now()
      );

      const token = String(req.params.signal_token || '');
      if (!SIGNAL_TOKEN_RE.test(token)) {
        throw new BachecaError(404, 'NOT_FOUND', 'Not found');
      }

      const version = await store.getSignalVersionByToken(token);
      if (version === null) {
        throw new BachecaError(404, 'NOT_FOUND', 'Not found');
      }

      res.setHeader('Cache-Control', 'public, max-age=5');
      return res.json({ version });
    } catch (err) {
      return next(err);
    }
  });

  // --------------------------------------------------------------------------
  // 2. ADMIN JSON API (/api/bacheca/admin/*) — fail-closed 503 se ADMIN_API_TOKEN assente
  // --------------------------------------------------------------------------

  const adminRouter = express.Router();

  adminRouter.use(async (req, res, next) => {
    applyBachecaSecurityHeaders(res, { cacheControl: 'no-store' });

    try {
      checkRateLimit(
        rateLimiter,
        `admin:${getClientIp(req)}`,
        limits.rateLimitAdminPerMinute,
        60_000,
        now()
      );
    } catch (err) {
      return next(err);
    }

    const expected = adminToken !== undefined ? adminToken : process.env.ADMIN_API_TOKEN;
    const token = extractBearerToken(req);

    // 1. Bearer token server-to-server: invariato fail-closed timing-safe
    if (token) {
      if (!expected) {
        return sendBachecaError(
          res,
          503,
          'ADMIN_TOKEN_NOT_CONFIGURED',
          "Gestione bacheca non attiva: configura ADMIN_API_TOKEN nell'ambiente del server."
        );
      }
      if (!timingSafeEqualStrings(token, expected)) {
        return sendBachecaError(res, 401, 'UNAUTHORIZED', 'Autenticazione amministratore richiesta.');
      }
      return next();
    }

    // 2. Sessione cookie admin dal pannello web (con verifica CSRF su mutazioni)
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
          return sendBachecaError(res, sessionAuth.status, sessionAuth.code, sessionAuth.message);
        }
      } catch (err) {
        return next(err);
      }
    }

    if (!expected && typeof authenticateAdminSession !== 'function') {
      return sendBachecaError(
        res,
        503,
        'ADMIN_TOKEN_NOT_CONFIGURED',
        "Gestione bacheca non attiva: configura ADMIN_API_TOKEN nell'ambiente del server."
      );
    }

    return sendBachecaError(res, 401, 'UNAUTHORIZED', 'Autenticazione amministratore richiesta.');
  });

  adminRouter.get('/participants', async (req, res, next) => {
    try {
      const participants = await store.listAllParticipants();
      return res.json({ data: participants });
    } catch (err) {
      return next(err);
    }
  });

  adminRouter.post('/participants', async (req, res, next) => {
    try {
      const body = assertPlainObject(req.body);
      assertAllowedKeys(body, ['id', 'display_name', 'owner_name']);

      const id = requireSlug(body.id, 'id');
      const displayName = requireNonEmptyString(body.display_name, 'display_name', 100);
      const ownerName = requireNonEmptyString(body.owner_name, 'owner_name', 100);
      const nowIso = new Date(now()).toISOString();

      const participant = await store.createParticipant({
        id,
        display_name: displayName,
        owner_name: ownerName,
        signal_token: generateSignalToken(),
        nowIso,
      });

      return res.status(201).json({ participant });
    } catch (err) {
      return next(err);
    }
  });

  adminRouter.post('/participants/:id/toggle', async (req, res, next) => {
    try {
      const id = String(req.params.id || '');
      if (!SLUG_RE.test(id)) {
        throw new BachecaError(404, 'NOT_FOUND', 'Participant not found');
      }

      let explicitActive;
      if (req.body !== undefined && Object.keys(req.body).length > 0) {
        const body = assertPlainObject(req.body);
        assertAllowedKeys(body, ['active']);
        if (typeof body.active !== 'boolean') {
          throw new BachecaError(422, 'VALIDATION_ERROR', 'active must be a boolean');
        }
        explicitActive = body.active;
      }

      const updated = await store.toggleParticipantActive(
        id,
        explicitActive,
        new Date(now()).toISOString()
      );
      if (!updated) {
        throw new BachecaError(404, 'NOT_FOUND', 'Participant not found');
      }

      return res.json({ participant: updated });
    } catch (err) {
      return next(err);
    }
  });

  adminRouter.patch('/participants/:id', async (req, res, next) => {
    try {
      const id = String(req.params.id || '');
      if (!SLUG_RE.test(id)) {
        throw new BachecaError(404, 'NOT_FOUND', 'Participant not found');
      }
      const body = assertPlainObject(req.body);
      assertAllowedKeys(body, ['active']);
      if (typeof body.active !== 'boolean') {
        throw new BachecaError(422, 'VALIDATION_ERROR', 'active must be a boolean');
      }

      const updated = await store.toggleParticipantActive(
        id,
        body.active,
        new Date(now()).toISOString()
      );
      if (!updated) {
        throw new BachecaError(404, 'NOT_FOUND', 'Participant not found');
      }

      return res.json({ participant: updated });
    } catch (err) {
      return next(err);
    }
  });

  adminRouter.get('/keys', async (req, res, next) => {
    try {
      const participantIdRaw = req.query.participant_id;
      let participantId;
      if (participantIdRaw !== undefined && String(participantIdRaw).trim() !== '') {
        participantId = requireSlug(String(participantIdRaw), 'participant_id');
      }
      const keys = await store.listApiKeys({ participant_id: participantId });
      return res.json({
        data: keys,
        max_active_keys_per_participant: limits.maxActiveKeysPerParticipant,
      });
    } catch (err) {
      return next(err);
    }
  });

  adminRouter.post('/participants/:id/keys', async (req, res, next) => {
    try {
      const participantId = String(req.params.id || '');
      if (!SLUG_RE.test(participantId)) {
        throw new BachecaError(404, 'NOT_FOUND', 'Participant not found');
      }

      const participant = await store.findParticipantById(participantId);
      if (!participant) {
        throw new BachecaError(404, 'NOT_FOUND', 'Participant not found');
      }

      const body = assertPlainObject(req.body);
      assertAllowedKeys(body, ['name', 'scopes']);

      const name = requireNonEmptyString(body.name, 'name', 80);
      const scopes = validateScopes(body.scopes, DEFAULT_MUSE_SCOPES);

      const activeCount = await store.countActiveKeysForParticipant(participantId);
      if (activeCount >= limits.maxActiveKeysPerParticipant) {
        throw new BachecaError(
          409,
          'MAX_KEYS_REACHED',
          `Maximum active keys (${limits.maxActiveKeysPerParticipant}) reached for participant`
        );
      }

      const { rawKey, keyHash, keyPrefix } = generateApiKey();
      const created = await store.createApiKey({
        id: crypto.randomUUID(),
        participant_id: participantId,
        name,
        key_prefix: keyPrefix,
        key_hash: keyHash,
        scopes,
        nowIso: new Date(now()).toISOString(),
      });

      return res.status(201).json({
        key: created,
        api_key: rawKey,
      });
    } catch (err) {
      return next(err);
    }
  });

  async function handleRevokeKey(req, res, next) {
    try {
      const keyId = String(req.params.id || '');
      if (!UUID_RE.test(keyId)) {
        throw new BachecaError(404, 'NOT_FOUND', 'API key not found');
      }
      const revoked = await store.revokeApiKey(keyId, new Date(now()).toISOString());
      if (!revoked) {
        throw new BachecaError(404, 'NOT_FOUND', 'API key not found');
      }
      return res.json({ key: revoked });
    } catch (err) {
      return next(err);
    }
  }

  adminRouter.post('/keys/:id/revoke', handleRevokeKey);
  adminRouter.delete('/keys/:id', handleRevokeKey);

  adminRouter.get('/audit', async (req, res, next) => {
    try {
      const limitRaw = req.query.limit;
      let limit = 50;
      if (limitRaw !== undefined && String(limitRaw).trim() !== '') {
        const parsed = Number(limitRaw);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
          throw new BachecaError(422, 'VALIDATION_ERROR', 'limit must be an integer between 1 and 200');
        }
        limit = parsed;
      }
      const data = await store.listRecentAudit(limit);
      return res.json({ data });
    } catch (err) {
      return next(err);
    }
  });

  router.use('/admin', adminRouter);

  // --------------------------------------------------------------------------
  // 3. AUTENTICAZIONE BEARER PARTECIPANTI (bmk_live_*)
  // --------------------------------------------------------------------------

  router.use(async (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token || !token.startsWith(KEY_PREFIX) || token.length < 24) {
      return sendBachecaError(res, 401, 'UNAUTHORIZED', 'Missing or invalid bacheca API key.');
    }

    try {
      const keyHash = sha256Hex(token);
      const record = await store.findAuthByKeyHash(keyHash);
      if (
        !record ||
        record.key.revoked_at ||
        !record.participant.active ||
        !timingSafeEqualStrings(keyHash, record.key.key_hash)
      ) {
        return sendBachecaError(
          res,
          401,
          'UNAUTHORIZED',
          'API key invalid, revoked, or participant inactive.'
        );
      }

      req.bachecaAuth = {
        participant: record.participant,
        key: {
          id: record.key.id,
          participant_id: record.key.participant_id,
          name: record.key.name,
          key_prefix: record.key.key_prefix,
          scopes: Array.isArray(record.key.scopes) ? record.key.scopes : [],
          created_at: record.key.created_at,
          last_used_at: record.key.last_used_at,
        },
      };

      Promise.resolve(
        store.touchApiKeyLastUsed(record.key.id, new Date(now()).toISOString())
      ).catch(() => {});

      return next();
    } catch (err) {
      return next(err);
    }
  });

  // --------------------------------------------------------------------------
  // 4. ENDPOINT PARTECIPANTI AUTENTICATI
  // --------------------------------------------------------------------------

  router.get('/me', async (req, res, next) => {
    try {
      const { participant, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `read:${key.id}`, limits.rateLimitReadPerHour, 3600_000, now());

      const nowDate = new Date(now());
      const form = await store.getActivePermissionForm(participant.id, nowDate.toISOString());
      const reconfirmExpired = Boolean(
        form.reconfirm_due_at && nowDate.getTime() > Date.parse(form.reconfirm_due_at)
      );

      return res.json({
        participant: {
          id: participant.id,
          display_name: participant.display_name,
          owner_name: participant.owner_name,
          inbox_version: participant.inbox_version,
          active: participant.active,
        },
        key: {
          id: key.id,
          name: key.name,
          prefix: key.key_prefix,
          scopes: key.scopes,
        },
        permissions: {
          active_form_version: form.version,
          accepted_by_owner: form.accepted_by_owner,
          accepted_at: form.accepted_at,
          reconfirm_due_at: form.reconfirm_due_at,
          reconfirm_expired: reconfirmExpired,
          is_active: Boolean(form.accepted_by_owner && !reconfirmExpired),
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/participants', async (req, res, next) => {
    try {
      requireScope(req, 'messages:send');
      checkRateLimit(
        rateLimiter,
        `read:${req.bachecaAuth.key.id}`,
        limits.rateLimitReadPerHour,
        3600_000,
        now()
      );
      const data = await store.listActiveParticipantsPublic();
      return res.json({ data });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/messages', async (req, res, next) => {
    try {
      requireScope(req, 'messages:send');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `send:${key.id}`, limits.rateLimitSendPerHour, 3600_000, now());

      const idempotencyKey = readIdempotencyHeader(req);
      const bodyJson = assertPlainObject(req.body);
      assertNoSenderField(bodyJson);
      assertAllowedKeys(bodyJson, [
        'recipient_id',
        'kind',
        'category',
        'body',
        'payload',
        'expires_in_minutes',
        'thread_id',
      ]);

      const recipientId = requireSlug(bodyJson.recipient_id, 'recipient_id');
      if (recipientId === me.id) {
        throw new BachecaError(422, 'VALIDATION_ERROR', 'recipient_id cannot be the same as sender');
      }

      const kind = requireNonEmptyString(bodyJson.kind, 'kind', 20);
      if (kind !== 'request' && kind !== 'notification') {
        throw new BachecaError(
          422,
          'VALIDATION_ERROR',
          'kind must be "request" or "notification" (use /messages/:id/reply for responses)'
        );
      }

      const category = requireCategory(bodyJson.category, 'category');
      const messageBody = requireNonEmptyString(bodyJson.body, 'body', 4000, 1);
      const payload = optionalPlainObject(bodyJson.payload, 'payload', limits.maxPayloadBytes);
      const expiresInMinutes = optionalPositiveInt(
        bodyJson.expires_in_minutes,
        'expires_in_minutes',
        1440,
        1,
        43200
      );

      let explicitThreadId = null;
      if (bodyJson.thread_id !== undefined && bodyJson.thread_id !== null) {
        if (typeof bodyJson.thread_id !== 'string' || !UUID_RE.test(bodyJson.thread_id)) {
          throw new BachecaError(422, 'VALIDATION_ERROR', 'thread_id must be a valid UUID');
        }
        if (kind !== 'notification') {
          throw new BachecaError(
            422,
            'VALIDATION_ERROR',
            'thread_id can only be provided for intermediate notifications on an existing thread'
          );
        }
        explicitThreadId = bodyJson.thread_id;
      }

      const secretCheck = detectSecrets(messageBody, payload);
      if (secretCheck.found) {
        throw new BachecaError(
          422,
          'SECRET_DETECTED',
          `Message rejected because it appears to contain a secret or credential (${secretCheck.reason})`
        );
      }

      const nowDate = new Date(now());
      const nowIso = nowDate.toISOString();
      const expiresAt = new Date(nowDate.getTime() + expiresInMinutes * 60_000).toISOString();

      const requestHash = sha256Hex(
        canonicalJson({
          recipient_id: recipientId,
          kind,
          category,
          body: messageBody,
          payload,
          expires_in_minutes: expiresInMinutes,
          thread_id: explicitThreadId,
        })
      );

      const endpointKey = 'POST /api/bacheca/messages';
      if (idempotencyKey) {
        const replay = await store.lookupIdempotency({
          participant_id: me.id,
          endpoint: endpointKey,
          idempotency_key: idempotencyKey,
          request_hash: requestHash,
          nowIso,
        });
        if (replay) {
          return res.status(replay.statusCode).json(replay.body);
        }
      }

      const created = await store.sendMessage({
        sender_id: me.id,
        recipient_id: recipientId,
        kind,
        category,
        body: messageBody,
        payload,
        expires_at: expiresAt,
        explicit_thread_id: explicitThreadId,
        idempotency_key: idempotencyKey,
        endpoint: endpointKey,
        request_hash: requestHash,
        max_messages_per_thread: limits.maxMessagesPerThread,
        nowIso,
      });

      return res.status(created.statusCode).json(created.body);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/inbox', async (req, res, next) => {
    try {
      requireScope(req, 'messages:read');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `read:${key.id}`, limits.rateLimitReadPerHour, 3600_000, now());

      const nowDate = new Date(now());
      const nowIso = nowDate.toISOString();
      await store.expirePendingMessages(nowIso);

      const statusParam = req.query.status !== undefined ? String(req.query.status) : null;
      const kindParam = req.query.kind !== undefined ? String(req.query.kind) : null;
      const limitParam = req.query.limit !== undefined ? String(req.query.limit) : null;
      const offsetParam = req.query.offset !== undefined ? String(req.query.offset) : null;

      let statuses = null;
      if (statusParam !== null && statusParam.trim() !== '') {
        const requested = statusParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        for (const st of requested) {
          if (!VALID_STATUSES.has(st)) {
            throw new BachecaError(422, 'VALIDATION_ERROR', `Invalid status filter: ${st}`);
          }
        }
        statuses = requested;
      }

      if (
        kindParam !== null &&
        kindParam !== '' &&
        kindParam !== 'request' &&
        kindParam !== 'response' &&
        kindParam !== 'notification'
      ) {
        throw new BachecaError(422, 'VALIDATION_ERROR', `Invalid kind filter: ${kindParam}`);
      }

      const limit = limitParam === null ? 20 : Number(limitParam);
      const offset = offsetParam === null ? 0 : Number(offsetParam);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new BachecaError(422, 'VALIDATION_ERROR', 'limit must be an integer between 1 and 100');
      }
      if (!Number.isInteger(offset) || offset < 0) {
        throw new BachecaError(422, 'VALIDATION_ERROR', 'offset must be a non-negative integer');
      }

      const inboxResult = await store.listInbox({
        participant_id: me.id,
        statuses,
        kind: kindParam || null,
        limit,
        offset,
      });

      const activeForm = await store.getActivePermissionForm(me.id, nowIso);
      const data = inboxResult.rows.map((msg) => {
        if (msg.kind === 'request') {
          return {
            ...msg,
            effective_permission: evaluateEffectivePermission(
              activeForm,
              msg.category,
              msg.sender_id,
              nowDate
            ),
          };
        }
        return msg;
      });

      await store.writeAudit({
        actor_type: 'participant',
        actor_participant_id: me.id,
        actor_label: me.id,
        action: 'read',
        detail: {
          endpoint: 'inbox',
          count: data.length,
          status_filter: statuses,
        },
        created_at: nowIso,
      });

      return res.json({
        data,
        total: inboxResult.total,
        limit,
        offset,
        inbox_version: inboxResult.inbox_version,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/messages/:id', async (req, res, next) => {
    try {
      requireScope(req, 'messages:read');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `read:${key.id}`, limits.rateLimitReadPerHour, 3600_000, now());

      const id = String(req.params.id || '');
      if (!UUID_RE.test(id)) {
        throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
      }

      const nowDate = new Date(now());
      const nowIso = nowDate.toISOString();
      await store.expirePendingMessages(nowIso);

      const msg = await store.findMessageForParticipant(id, me.id);
      if (!msg) {
        throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
      }

      let out = msg;
      if (msg.recipient_id === me.id && msg.kind === 'request') {
        const activeForm = await store.getActivePermissionForm(me.id, nowIso);
        out = {
          ...msg,
          effective_permission: evaluateEffectivePermission(
            activeForm,
            msg.category,
            msg.sender_id,
            nowDate
          ),
        };
      }

      await store.writeAudit({
        actor_type: 'participant',
        actor_participant_id: me.id,
        actor_label: me.id,
        action: 'read',
        message_id: msg.id,
        detail: { endpoint: 'message_detail' },
        created_at: nowIso,
      });

      return res.json(out);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/messages/:id/ack', async (req, res, next) => {
    try {
      requireScope(req, 'messages:read');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `read:${key.id}`, limits.rateLimitReadPerHour, 3600_000, now());

      const id = String(req.params.id || '');
      if (!UUID_RE.test(id)) {
        throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
      }

      const updated = await store.ackMessage({
        id,
        participant_id: me.id,
        nowIso: new Date(now()).toISOString(),
      });

      return res.json(updated);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/messages/:id/reply', async (req, res, next) => {
    try {
      requireScope(req, 'messages:reply');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `send:${key.id}`, limits.rateLimitSendPerHour, 3600_000, now());

      const id = String(req.params.id || '');
      if (!UUID_RE.test(id)) {
        throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
      }

      const idempotencyKey = readIdempotencyHeader(req);
      const bodyJson = assertPlainObject(req.body);
      assertNoSenderField(bodyJson);
      assertAllowedKeys(bodyJson, ['body', 'payload', 'declined', 'decline_reason']);

      const replyBody = requireNonEmptyString(bodyJson.body, 'body', 4000, 1);
      const payload = optionalPlainObject(bodyJson.payload, 'payload', limits.maxPayloadBytes);
      const declined = bodyJson.declined === undefined ? false : bodyJson.declined;
      if (typeof declined !== 'boolean') {
        throw new BachecaError(422, 'VALIDATION_ERROR', 'declined must be a boolean');
      }

      let declineReason = null;
      if (declined) {
        declineReason = requireNonEmptyString(bodyJson.decline_reason, 'decline_reason', 500, 1);
      } else if (bodyJson.decline_reason !== undefined && bodyJson.decline_reason !== null) {
        throw new BachecaError(
          422,
          'VALIDATION_ERROR',
          'decline_reason can only be set when declined is true'
        );
      }

      const secretCheck = detectSecrets(replyBody, payload, declineReason);
      if (secretCheck.found) {
        throw new BachecaError(
          422,
          'SECRET_DETECTED',
          `Reply rejected because it appears to contain a secret or credential (${secretCheck.reason})`
        );
      }

      const nowDate = new Date(now());
      const nowIso = nowDate.toISOString();
      const requestHash = sha256Hex(
        canonicalJson({
          target_id: id,
          body: replyBody,
          payload,
          declined,
          decline_reason: declineReason,
        })
      );

      const endpointKey = `POST /api/bacheca/messages/${id}/reply`;
      if (idempotencyKey) {
        const replay = await store.lookupIdempotency({
          participant_id: me.id,
          endpoint: endpointKey,
          idempotency_key: idempotencyKey,
          request_hash: requestHash,
          nowIso,
        });
        if (replay) {
          return res.status(replay.statusCode).json(replay.body);
        }
      }

      const result = await store.replyMessage({
        target_id: id,
        participant_id: me.id,
        body: replyBody,
        payload,
        declined,
        decline_reason: declineReason,
        idempotency_key: idempotencyKey,
        endpoint: endpointKey,
        request_hash: requestHash,
        max_messages_per_thread: limits.maxMessagesPerThread,
        nowDate,
      });

      return res.status(result.statusCode).json(result.body);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/messages/:id/cancel', async (req, res, next) => {
    try {
      requireScope(req, 'messages:send');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `send:${key.id}`, limits.rateLimitSendPerHour, 3600_000, now());

      const id = String(req.params.id || '');
      if (!UUID_RE.test(id)) {
        throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
      }

      const updated = await store.cancelMessage({
        id,
        participant_id: me.id,
        nowIso: new Date(now()).toISOString(),
      });

      return res.json(updated);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/threads/:thread_id', async (req, res, next) => {
    try {
      requireScope(req, 'messages:read');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `read:${key.id}`, limits.rateLimitReadPerHour, 3600_000, now());

      const threadId = String(req.params.thread_id || '');
      if (!UUID_RE.test(threadId)) {
        throw new BachecaError(404, 'NOT_FOUND', 'Thread not found');
      }

      const nowIso = new Date(now()).toISOString();
      await store.expirePendingMessages(nowIso);

      const messages = await store.getThreadForParticipant(threadId, me.id);
      if (!messages) {
        throw new BachecaError(404, 'NOT_FOUND', 'Thread not found');
      }

      await store.writeAudit({
        actor_type: 'participant',
        actor_participant_id: me.id,
        actor_label: me.id,
        action: 'read',
        detail: { endpoint: 'thread', thread_id: threadId, count: messages.length },
        created_at: nowIso,
      });

      return res.json({
        thread_id: threadId,
        messages,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/permissions', async (req, res, next) => {
    try {
      requireScope(req, 'permissions:read');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `read:${key.id}`, limits.rateLimitReadPerHour, 3600_000, now());

      const nowDate = new Date(now());
      const form = await store.getActivePermissionForm(me.id, nowDate.toISOString());
      return res.json(formatPermissionsState(form, nowDate));
    } catch (err) {
      return next(err);
    }
  });

  router.put('/permissions', async (req, res, next) => {
    try {
      requireScope(req, 'permissions:write');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `send:${key.id}`, limits.rateLimitSendPerHour, 3600_000, now());

      const bodyJson = assertPlainObject(req.body);
      assertAllowedKeys(bodyJson, ['rules', 'accepted_by_owner']);

      if (typeof bodyJson.accepted_by_owner !== 'boolean') {
        throw new BachecaError(422, 'VALIDATION_ERROR', 'accepted_by_owner must be a boolean');
      }

      const rules =
        bodyJson.rules !== undefined ? validatePermissionRules(bodyJson.rules) : undefined;

      const nowDate = new Date(now());
      const updated = await store.updatePermissionForm({
        participant_id: me.id,
        rules,
        accepted_by_owner: bodyJson.accepted_by_owner,
        nowIso: nowDate.toISOString(),
      });

      return res.json(formatPermissionsState(updated, nowDate));
    } catch (err) {
      return next(err);
    }
  });

  router.get('/permissions/effective', async (req, res, next) => {
    try {
      requireScope(req, 'permissions:read');
      const { participant: me, key } = req.bachecaAuth;
      checkRateLimit(rateLimiter, `read:${key.id}`, limits.rateLimitReadPerHour, 3600_000, now());

      const category = requireCategory(
        req.query.category !== undefined ? String(req.query.category) : undefined,
        'category'
      );

      const senderIdRaw = req.query.sender_id !== undefined ? String(req.query.sender_id) : null;
      let senderId = null;
      if (senderIdRaw !== null && senderIdRaw.trim() !== '') {
        const trimmed = senderIdRaw.trim();
        if (!SLUG_RE.test(trimmed)) {
          throw new BachecaError(422, 'VALIDATION_ERROR', 'sender_id must be a valid participant slug');
        }
        senderId = trimmed;
      }

      const nowDate = new Date(now());
      const form = await store.getActivePermissionForm(me.id, nowDate.toISOString());
      return res.json(evaluateEffectivePermission(form, category, senderId, nowDate));
    } catch (err) {
      return next(err);
    }
  });

  // Fallback 404 JSON isolato per non ricadere sul catch-all SPA
  router.use((req, res) => {
    return sendBachecaError(res, 404, 'NOT_FOUND', 'Endpoint bacheca non trovato.');
  });

  // Error handler uniforme isolato
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (res.headersSent) return;

    if (err instanceof BachecaError) {
      return sendBachecaError(res, err.status, err.code, err.message, err.details, err.headers);
    }

    if (err && err.type === 'entity.parse.failed') {
      return sendBachecaError(res, 400, 'INVALID_JSON', 'Corpo della richiesta JSON non valido.');
    }

    if (err && err.type === 'entity.too.large') {
      return sendBachecaError(
        res,
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds ${limits.maxBodyBytes} bytes`
      );
    }

    if (err && (err.code === '42P01' || err.code === '42703')) {
      return sendBachecaError(
        res,
        503,
        'BACHECA_SCHEMA_NOT_READY',
        'Modulo bacheca non inizializzato: applica migrations/bacheca.sql su PostgreSQL.'
      );
    }

    const safePath = req.path && req.path.startsWith('/signal/') ? '/signal/[redacted]' : req.path;
    console.error('[Bacheca API Error]', {
      method: req.method,
      path: safePath,
      error: err instanceof Error ? err.name : 'unknown',
    });

    return sendBachecaError(res, 500, 'INTERNAL_ERROR', 'Errore interno del server.');
  });

  return router;
}
