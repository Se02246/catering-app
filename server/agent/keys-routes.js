import express from 'express';
import { createAdminAuthMiddleware, generateApiKey, sendError } from './auth.js';
import {
  ValidationError,
  parsePositiveIntId,
  validateCreateAgentKeyPayload,
} from './validation.js';

export const MAX_ACTIVE_KEYS = 10;

/**
 * Router admin per la gestione delle chiavi API Agent (/api/agent-keys).
 * Non espone mai key_hash; mostra la chiave in chiaro solo alla creazione.
 */
export function createAgentKeysRouter({
  store,
  adminToken,
  authenticateAdminSession,
  rateLimitWindowMs = 60_000,
  rateLimitMax = 60,
  now = Date.now,
} = {}) {
  const router = express.Router();

  router.use(
    createAdminAuthMiddleware({
      expectedToken: adminToken,
      authenticateAdminSession,
      rateLimitWindowMs,
      rateLimitMax,
      now,
    })
  );

  // Lista chiavi (senza hash)
  router.get('/', async (req, res, next) => {
    try {
      const keys = await store.listApiKeys();
      const activeCount = keys.filter((k) => !k.revoked_at).length;
      res.json({
        keys,
        active_count: activeCount,
        max_active_keys: MAX_ACTIVE_KEYS,
      });
    } catch (err) {
      next(err);
    }
  });

  // Crea nuova chiave API (mostrata in chiaro una sola volta)
  router.post('/', async (req, res, next) => {
    try {
      const payload = validateCreateAgentKeyPayload(req.body);
      const activeCount = await store.countActiveApiKeys();
      if (activeCount >= MAX_ACTIVE_KEYS) {
        return sendError(
          res,
          409,
          'MAX_KEYS_REACHED',
          `Numero massimo di ${MAX_ACTIVE_KEYS} chiavi attive raggiunto. Revoca una chiave esistente prima di crearne una nuova.`
        );
      }

      const { rawKey, keyPrefix, keyHash } = generateApiKey();
      const created = await store.createApiKey({
        name: payload.name,
        key_prefix: keyPrefix,
        key_hash: keyHash,
        scopes: payload.scopes,
        owner: payload.owner ?? null,
      });

      await store.writeAuditLog({
        key_id: created.id,
        action: 'key_create',
        resource: 'agent_api_key',
        resource_id: created.id,
        details: { name: created.name, scopes: created.scopes },
      });

      return res.status(201).json({
        key: created,
        api_key: rawKey,
      });
    } catch (err) {
      return next(err);
    }
  });

  // Revoca chiave esistente
  router.delete('/:id', async (req, res, next) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) {
        return sendError(res, 404, 'NOT_FOUND', 'Chiave API non trovata.');
      }

      const revoked = await store.revokeApiKey(id);
      if (!revoked) {
        return sendError(res, 404, 'NOT_FOUND', 'Chiave API non trovata.');
      }

      await store.writeAuditLog({
        key_id: revoked.id,
        action: 'key_revoke',
        resource: 'agent_api_key',
        resource_id: revoked.id,
        details: { name: revoked.name },
      });

      return res.json({ key: revoked });
    } catch (err) {
      return next(err);
    }
  });

  // Fallback 404
  router.use((req, res) => {
    return sendError(res, 404, 'NOT_FOUND', 'Endpoint non trovato.');
  });

  // Error handler uniforme
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err instanceof ValidationError) {
      return sendError(res, 422, err.code, err.message, err.details);
    }
    if (err && err.type === 'entity.parse.failed') {
      return sendError(res, 400, 'INVALID_JSON', 'Corpo della richiesta JSON non valido.');
    }
    console.error('[Agent Keys API Error]', err);
    return sendError(res, 500, 'INTERNAL_ERROR', 'Errore interno del server.');
  });

  return router;
}
