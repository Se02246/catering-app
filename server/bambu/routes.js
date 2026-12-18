// GET /api/bambu/status — stato corrente della stampante, sola lettura.
//
// Autenticato con una chiave bacheca valida di un partecipante qualsiasi
// (stessa auth di /api/bacheca: Bearer bmk_live_*), così i tre Muse
// possono leggerlo senza aprire nuove connessioni MQTT verso Bambu.
// Senza auth: 401 e nessun dato. Nessun endpoint di controllo.

import { Router } from 'express';
import {
  KEY_PREFIX,
  extractBearerToken,
  sendBachecaError,
  sha256Hex,
  timingSafeEqualStrings,
  applyBachecaSecurityHeaders,
} from '../bacheca/security.js';

export function createBambuRouter({ watcher, bachecaStore, now = () => Date.now() }) {
  const router = Router();

  router.use((req, res, next) => {
    applyBachecaSecurityHeaders(res);
    next();
  });

  router.get('/status', async (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token || !token.startsWith(KEY_PREFIX) || token.length < 24) {
      return sendBachecaError(res, 401, 'UNAUTHORIZED', 'Missing or invalid bacheca API key.');
    }
    try {
      const keyHash = sha256Hex(token);
      const record = await bachecaStore.findAuthByKeyHash(keyHash);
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
      Promise.resolve(
        bachecaStore.touchApiKeyLastUsed(record.key.id, new Date(now()).toISOString())
      ).catch(() => {});
      return res.json(watcher.getStatus());
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
