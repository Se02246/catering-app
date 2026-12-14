import crypto from 'node:crypto';
import {
  addMonthsIso,
  cloneDefaultPermissionRules,
  evaluateEffectivePermission,
} from './permissions.js';
import { BachecaError } from './security.js';

function toIso(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function parseJson(val, fallback = null) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }
  return val;
}

function mapParticipantRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    display_name: row.display_name,
    owner_name: row.owner_name,
    signal_token: row.signal_token,
    inbox_version: Number(row.inbox_version),
    active: Boolean(row.active),
    created_at: toIso(row.created_at),
  };
}

function mapApiKeyRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    participant_id: row.participant_id,
    name: row.name,
    key_prefix: row.key_prefix,
    scopes: Array.isArray(row.scopes) ? row.scopes : parseJson(row.scopes, []),
    created_at: toIso(row.created_at),
    last_used_at: toIso(row.last_used_at),
    revoked_at: toIso(row.revoked_at),
  };
}

function mapMessageRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    thread_id: row.thread_id,
    in_reply_to: row.in_reply_to ?? null,
    sender_id: row.sender_id,
    recipient_id: row.recipient_id,
    kind: row.kind,
    category: row.category,
    body: row.body,
    payload: row.payload !== null && row.payload !== undefined ? parseJson(row.payload, null) : null,
    status: row.status,
    decline_reason: row.decline_reason ?? null,
    permission_level: row.permission_level ?? null,
    expires_at: toIso(row.expires_at),
    created_at: toIso(row.created_at),
    read_at: toIso(row.read_at),
    answered_at: toIso(row.answered_at),
  };
}

function mapFormRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    participant_id: row.participant_id,
    version: Number(row.version),
    rules: parseJson(row.rules, {}),
    accepted_by_owner: Boolean(row.accepted_by_owner),
    accepted_at: toIso(row.accepted_at),
    reconfirm_due_at: toIso(row.reconfirm_due_at),
    created_at: toIso(row.created_at),
    superseded_at: toIso(row.superseded_at),
  };
}

function mapAuditRow(row) {
  return {
    id: Number(row.id),
    actor_type: row.actor_type,
    actor_participant_id: row.actor_participant_id ?? null,
    actor_label: row.actor_label,
    action: row.action,
    message_id: row.message_id ?? null,
    detail: parseJson(row.detail, {}),
    created_at: toIso(row.created_at),
  };
}

async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignora errori di rollback su transazione già abortita
    }
    throw err;
  } finally {
    client.release();
  }
}

async function insertAudit(client, { actor_type, actor_participant_id = null, actor_label, action, message_id = null, detail = {}, created_at }) {
  await client.query(
    `INSERT INTO bacheca_audit_log (
      actor_type, actor_participant_id, actor_label, action, message_id, detail, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [
      actor_type,
      actor_participant_id,
      actor_label,
      action,
      message_id,
      JSON.stringify(detail ?? {}),
      created_at,
    ]
  );
}

async function getOrCreateActiveForm(client, participantId, nowIso) {
  const existing = await client.query(
    `SELECT id, participant_id, version, rules, accepted_by_owner, accepted_at, reconfirm_due_at, created_at, superseded_at
     FROM bacheca_permission_forms
     WHERE participant_id = $1 AND superseded_at IS NULL
     ORDER BY version DESC
     LIMIT 1`,
    [participantId]
  );
  if (existing.rows[0]) {
    return mapFormRow(existing.rows[0]);
  }

  const formId = crypto.randomUUID();
  const rules = cloneDefaultPermissionRules();
  const inserted = await client.query(
    `INSERT INTO bacheca_permission_forms (
      id, participant_id, version, rules, accepted_by_owner, accepted_at, reconfirm_due_at, created_at, superseded_at
    ) VALUES ($1, $2, 1, $3::jsonb, FALSE, NULL, NULL, $4, NULL)
    RETURNING id, participant_id, version, rules, accepted_by_owner, accepted_at, reconfirm_due_at, created_at, superseded_at`,
    [formId, participantId, JSON.stringify(rules), nowIso]
  );
  return mapFormRow(inserted.rows[0]);
}

async function lookupIdempotencyWithClient(client, { participant_id, endpoint, idempotency_key, request_hash, nowIso }) {
  const res = await client.query(
    `SELECT request_hash, status_code, response_body, expires_at
     FROM bacheca_idempotency_keys
     WHERE participant_id = $1 AND endpoint = $2 AND idempotency_key = $3`,
    [participant_id, endpoint, idempotency_key]
  );
  const row = res.rows[0];
  if (!row) return null;

  const expiresAtIso = toIso(row.expires_at);
  if (expiresAtIso && expiresAtIso <= nowIso) {
    await client.query(
      `DELETE FROM bacheca_idempotency_keys
       WHERE participant_id = $1 AND endpoint = $2 AND idempotency_key = $3`,
      [participant_id, endpoint, idempotency_key]
    );
    return null;
  }

  if (row.request_hash !== request_hash) {
    throw new BachecaError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'Idempotency-Key was already used with a different request payload'
    );
  }

  return {
    statusCode: Number(row.status_code),
    body: parseJson(row.response_body, {}),
  };
}

async function storeIdempotencyWithClient(
  client,
  { participant_id, endpoint, idempotency_key, request_hash, status_code, response_body, nowIso }
) {
  const expiresAt = new Date(Date.parse(nowIso) + 24 * 60 * 60 * 1000).toISOString();
  await client.query(
    `INSERT INTO bacheca_idempotency_keys (
      participant_id, endpoint, idempotency_key, request_hash, status_code, response_body, created_at, expires_at
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
    ON CONFLICT (participant_id, endpoint, idempotency_key) DO UPDATE SET
      request_hash = EXCLUDED.request_hash,
      status_code = EXCLUDED.status_code,
      response_body = EXCLUDED.response_body,
      created_at = EXCLUDED.created_at,
      expires_at = EXCLUDED.expires_at`,
    [
      participant_id,
      endpoint,
      idempotency_key,
      request_hash,
      status_code,
      JSON.stringify(response_body),
      nowIso,
      expiresAt,
    ]
  );
}

async function expirePendingWithClient(client, nowIso) {
  const res = await client.query(
    `UPDATE bacheca_messages
     SET status = 'expired'
     WHERE status IN ('pending', 'read')
       AND kind != 'response'
       AND expires_at IS NOT NULL
       AND expires_at <= $1
     RETURNING id, sender_id, recipient_id, thread_id`,
    [nowIso]
  );

  for (const row of res.rows) {
    await insertAudit(client, {
      actor_type: 'system',
      actor_participant_id: null,
      actor_label: 'expiry',
      action: 'expire',
      message_id: row.id,
      detail: {
        sender_id: row.sender_id,
        recipient_id: row.recipient_id,
        thread_id: row.thread_id,
      },
      created_at: nowIso,
    });
  }

  return res.rows.length;
}

const MESSAGE_COLUMNS = `
  id, thread_id, in_reply_to, sender_id, recipient_id, kind, category, body, payload,
  status, decline_reason, permission_level, expires_at, created_at, read_at, answered_at
`;

/**
 * Store PostgreSQL parametrizzato per il modulo privato Bacheca.
 * Nessuna query viene eseguita all'istanziazione (zero query allo startup).
 */
export function createBachecaStore(pool) {
  // Cache in memoria delle versioni segnale: il polling ogni 30s delle
  // sentinelle non deve interrogare PostgreSQL, altrimenti il compute Neon
  // non va mai in scale-to-zero (sospensione dopo 5 min senza query) e
  // consuma CU-hours 24 ore su 24. La cache si popola alla prima lettura
  // per token e si aggiorna dopo il commit di invio/risposta, gli unici
  // punti che incrementano inbox_version. Al riavvio del server la prima
  // lettura per partecipante ripopola la cache dal database.
  // Presuppone una singola istanza del server (deployment Coolify attuale).
  const signalCache = new Map(); // signal_token -> { participantId, version }

  function cacheSignalVersion(signalToken, participantId, version) {
    if (!signalToken) return;
    signalCache.set(signalToken, { participantId, version: Number(version) });
  }

  function evictSignalVersion(participantId) {
    for (const [token, entry] of signalCache) {
      if (entry.participantId === participantId) signalCache.delete(token);
    }
  }

  return {
    async healthCheck() {
      await pool.query('SELECT 1 FROM bacheca_participants LIMIT 0');
      return true;
    },

    async findAuthByKeyHash(keyHash) {
      const res = await pool.query(
        `SELECT
           k.id AS key_id,
           k.participant_id AS key_participant_id,
           k.name AS key_name,
           k.key_prefix,
           k.key_hash,
           k.scopes,
           k.created_at AS key_created_at,
           k.last_used_at,
           k.revoked_at,
           p.id AS p_id,
           p.display_name,
           p.owner_name,
           p.signal_token,
           p.inbox_version,
           p.active,
           p.created_at AS p_created_at
         FROM bacheca_api_keys k
         JOIN bacheca_participants p ON p.id = k.participant_id
         WHERE k.key_hash = $1
         LIMIT 1`,
        [keyHash]
      );
      const row = res.rows[0];
      if (!row) return null;

      return {
        key: {
          id: row.key_id,
          participant_id: row.key_participant_id,
          name: row.key_name,
          key_prefix: row.key_prefix,
          key_hash: row.key_hash,
          scopes: Array.isArray(row.scopes) ? row.scopes : parseJson(row.scopes, []),
          created_at: toIso(row.key_created_at),
          last_used_at: toIso(row.last_used_at),
          revoked_at: toIso(row.revoked_at),
        },
        participant: {
          id: row.p_id,
          display_name: row.display_name,
          owner_name: row.owner_name,
          signal_token: row.signal_token,
          inbox_version: Number(row.inbox_version),
          active: Boolean(row.active),
          created_at: toIso(row.p_created_at),
        },
      };
    },

    async touchApiKeyLastUsed(keyId, nowIso) {
      await pool.query(
        'UPDATE bacheca_api_keys SET last_used_at = $2 WHERE id = $1',
        [keyId, nowIso]
      );
    },

    async getSignalVersionByToken(signalToken) {
      const cached = signalCache.get(signalToken);
      if (cached) return cached.version;

      const res = await pool.query(
        `SELECT id, inbox_version
         FROM bacheca_participants
         WHERE signal_token = $1 AND active = TRUE
         LIMIT 1`,
        [signalToken]
      );
      if (!res.rows[0]) return null;
      const version = Number(res.rows[0].inbox_version);
      cacheSignalVersion(signalToken, res.rows[0].id, version);
      return version;
    },

    async listActiveParticipantsPublic() {
      const res = await pool.query(
        `SELECT id, display_name
         FROM bacheca_participants
         WHERE active = TRUE
         ORDER BY id ASC`
      );
      return res.rows.map((r) => ({ id: r.id, display_name: r.display_name }));
    },

    async listAllParticipants() {
      const res = await pool.query(
        `SELECT id, display_name, owner_name, signal_token, inbox_version, active, created_at
         FROM bacheca_participants
         ORDER BY created_at ASC, id ASC`
      );
      return res.rows.map(mapParticipantRow);
    },

    async findParticipantById(id) {
      const res = await pool.query(
        `SELECT id, display_name, owner_name, signal_token, inbox_version, active, created_at
         FROM bacheca_participants
         WHERE id = $1
         LIMIT 1`,
        [id]
      );
      return mapParticipantRow(res.rows[0]);
    },

    async createParticipant({ id, display_name, owner_name, signal_token, default_rules, nowIso }) {
      try {
        const created = await withTransaction(pool, async (client) => {
          const pRes = await client.query(
            `INSERT INTO bacheca_participants (
              id, display_name, owner_name, signal_token, inbox_version, active, created_at
            ) VALUES ($1, $2, $3, $4, 0, TRUE, $5)
            RETURNING id, display_name, owner_name, signal_token, inbox_version, active, created_at`,
            [id, display_name, owner_name, signal_token, nowIso]
          );

          const formId = crypto.randomUUID();
          const initialRules = default_rules ?? cloneDefaultPermissionRules();
          await client.query(
            `INSERT INTO bacheca_permission_forms (
              id, participant_id, version, rules, accepted_by_owner, accepted_at, reconfirm_due_at, created_at, superseded_at
            ) VALUES ($1, $2, 1, $3::jsonb, FALSE, NULL, NULL, $4, NULL)`,
            [formId, id, JSON.stringify(initialRules), nowIso]
          );

          await insertAudit(client, {
            actor_type: 'admin',
            actor_participant_id: null,
            actor_label: 'admin',
            action: 'participant_create',
            detail: { participant_id: id, display_name, owner_name },
            created_at: nowIso,
          });

          return mapParticipantRow(pRes.rows[0]);
        });
        cacheSignalVersion(created.signal_token, created.id, created.inbox_version);
        return created;
      } catch (err) {
        if (err && err.code === '23505') {
          throw new BachecaError(409, 'PARTICIPANT_EXISTS', `Participant "${id}" already exists`);
        }
        throw err;
      }
    },

    async toggleParticipantActive(id, explicitActive, nowIso) {
      const updated = await withTransaction(pool, async (client) => {
        const res = await client.query(
          `UPDATE bacheca_participants
           SET active = COALESCE($2::boolean, NOT active)
           WHERE id = $1
           RETURNING id, display_name, owner_name, signal_token, inbox_version, active, created_at`,
          [id, explicitActive === undefined ? null : Boolean(explicitActive)]
        );
        const updated = mapParticipantRow(res.rows[0]);
        if (!updated) return null;

        await insertAudit(client, {
          actor_type: 'admin',
          actor_participant_id: null,
          actor_label: 'admin',
          action: 'participant_toggle',
          detail: { participant_id: id, active: updated.active },
          created_at: nowIso,
        });

        return updated;
      });
      if (updated) {
        if (updated.active) {
          cacheSignalVersion(updated.signal_token, updated.id, updated.inbox_version);
        } else {
          evictSignalVersion(updated.id);
        }
      }
      return updated;
    },

    async listApiKeys({ participant_id } = {}) {
      const res = participant_id
        ? await pool.query(
            `SELECT id, participant_id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
             FROM bacheca_api_keys
             WHERE participant_id = $1
             ORDER BY created_at DESC, id DESC`,
            [participant_id]
          )
        : await pool.query(
            `SELECT id, participant_id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
             FROM bacheca_api_keys
             ORDER BY created_at DESC, id DESC`
          );
      return res.rows.map(mapApiKeyRow);
    },

    async countActiveKeysForParticipant(participantId) {
      const res = await pool.query(
        `SELECT COUNT(*)::int AS count
         FROM bacheca_api_keys
         WHERE participant_id = $1 AND revoked_at IS NULL`,
        [participantId]
      );
      return Number(res.rows[0]?.count || 0);
    },

    async createApiKey({ id, participant_id, name, key_prefix, key_hash, scopes, nowIso }) {
      return withTransaction(pool, async (client) => {
        const res = await client.query(
          `INSERT INTO bacheca_api_keys (
            id, participant_id, name, key_prefix, key_hash, scopes, created_at, last_used_at, revoked_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL)
          RETURNING id, participant_id, name, key_prefix, scopes, created_at, last_used_at, revoked_at`,
          [id, participant_id, name, key_prefix, key_hash, scopes, nowIso]
        );
        const created = mapApiKeyRow(res.rows[0]);

        await insertAudit(client, {
          actor_type: 'admin',
          actor_participant_id: null,
          actor_label: 'admin',
          action: 'key_create',
          detail: {
            participant_id,
            key_id: created.id,
            key_name: created.name,
            key_prefix: created.key_prefix,
            scopes: created.scopes,
          },
          created_at: nowIso,
        });

        return created;
      });
    },

    async revokeApiKey(keyId, nowIso) {
      return withTransaction(pool, async (client) => {
        const res = await client.query(
          `UPDATE bacheca_api_keys
           SET revoked_at = COALESCE(revoked_at, $2)
           WHERE id = $1
           RETURNING id, participant_id, name, key_prefix, scopes, created_at, last_used_at, revoked_at`,
          [keyId, nowIso]
        );
        const revoked = mapApiKeyRow(res.rows[0]);
        if (!revoked) return null;

        await insertAudit(client, {
          actor_type: 'admin',
          actor_participant_id: null,
          actor_label: 'admin',
          action: 'key_revoke',
          detail: {
            participant_id: revoked.participant_id,
            key_id: revoked.id,
            key_name: revoked.name,
            key_prefix: revoked.key_prefix,
          },
          created_at: nowIso,
        });

        return revoked;
      });
    },

    async listRecentAudit(limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
      const res = await pool.query(
        `SELECT id, actor_type, actor_participant_id, actor_label, action, message_id, detail, created_at
         FROM bacheca_audit_log
         ORDER BY id DESC
         LIMIT $1`,
        [safeLimit]
      );
      return res.rows.map(mapAuditRow);
    },

    async writeAudit(entry) {
      await insertAudit(pool, {
        ...entry,
        created_at: entry.created_at ?? new Date().toISOString(),
      });
    },

    async getActivePermissionForm(participantId, nowIso) {
      return withTransaction(pool, async (client) => {
        return getOrCreateActiveForm(client, participantId, nowIso);
      });
    },

    async updatePermissionForm({ participant_id, rules, accepted_by_owner, nowIso }) {
      return withTransaction(pool, async (client) => {
        const previous = await getOrCreateActiveForm(client, participant_id, nowIso);
        const nextRules = rules ?? previous.rules;
        const nextVersion = previous.version + 1;
        const acceptedAt = accepted_by_owner ? nowIso : null;
        const reconfirmDueAt = accepted_by_owner ? addMonthsIso(nowIso, 3) : null;
        const nextId = crypto.randomUUID();

        await client.query(
          `UPDATE bacheca_permission_forms
           SET superseded_at = $2
           WHERE id = $1 AND superseded_at IS NULL`,
          [previous.id, nowIso]
        );

        const inserted = await client.query(
          `INSERT INTO bacheca_permission_forms (
            id, participant_id, version, rules, accepted_by_owner, accepted_at, reconfirm_due_at, created_at, superseded_at
          ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, NULL)
          RETURNING id, participant_id, version, rules, accepted_by_owner, accepted_at, reconfirm_due_at, created_at, superseded_at`,
          [
            nextId,
            participant_id,
            nextVersion,
            JSON.stringify(nextRules),
            Boolean(accepted_by_owner),
            acceptedAt,
            reconfirmDueAt,
            nowIso,
          ]
        );

        await insertAudit(client, {
          actor_type: 'participant',
          actor_participant_id: participant_id,
          actor_label: participant_id,
          action: 'form_update',
          detail: {
            previous_version: previous.version,
            new_version: nextVersion,
            accepted_by_owner: Boolean(accepted_by_owner),
            reconfirm_due_at: reconfirmDueAt,
            categories_count: Object.keys(nextRules).length,
          },
          created_at: nowIso,
        });

        return mapFormRow(inserted.rows[0]);
      });
    },

    async expirePendingMessages(nowIso) {
      return withTransaction(pool, async (client) => {
        return expirePendingWithClient(client, nowIso);
      });
    },

    async lookupIdempotency({ participant_id, endpoint, idempotency_key, request_hash, nowIso }) {
      return withTransaction(pool, async (client) => {
        return lookupIdempotencyWithClient(client, {
          participant_id,
          endpoint,
          idempotency_key,
          request_hash,
          nowIso,
        });
      });
    },

    async sendMessage({
      sender_id,
      recipient_id,
      kind,
      category,
      body,
      payload,
      expires_at,
      explicit_thread_id,
      idempotency_key,
      endpoint,
      request_hash,
      max_messages_per_thread,
      nowIso,
    }) {
      let pendingSignal = null;
      const result = await withTransaction(pool, async (client) => {
        if (idempotency_key) {
          const replay = await lookupIdempotencyWithClient(client, {
            participant_id: sender_id,
            endpoint,
            idempotency_key,
            request_hash,
            nowIso,
          });
          if (replay) return replay;
        }

        const recipientRes = await client.query(
          'SELECT id, active FROM bacheca_participants WHERE id = $1 LIMIT 1',
          [recipient_id]
        );
        const recipient = recipientRes.rows[0];
        if (!recipient || !recipient.active) {
          throw new BachecaError(
            422,
            'VALIDATION_ERROR',
            'Recipient participant does not exist or is inactive'
          );
        }

        const id = crypto.randomUUID();
        const threadId = explicit_thread_id ?? id;

        if (explicit_thread_id) {
          const threadRes = await client.query(
            `SELECT sender_id, recipient_id
             FROM bacheca_messages
             WHERE thread_id = $1
             ORDER BY created_at ASC`,
            [explicit_thread_id]
          );
          if (threadRes.rows.length === 0) {
            throw new BachecaError(404, 'NOT_FOUND', 'Thread not found');
          }
          const belongsToBoth = threadRes.rows.some(
            (row) =>
              (row.sender_id === sender_id && row.recipient_id === recipient_id) ||
              (row.sender_id === recipient_id && row.recipient_id === sender_id)
          );
          if (!belongsToBoth) {
            throw new BachecaError(404, 'NOT_FOUND', 'Thread not found');
          }
          if (threadRes.rows.length >= max_messages_per_thread) {
            throw new BachecaError(
              422,
              'THREAD_LIMIT_EXCEEDED',
              `Thread has reached maximum of ${max_messages_per_thread} messages`
            );
          }
        }

        await client.query(
          `INSERT INTO bacheca_messages (
            id, thread_id, in_reply_to, sender_id, recipient_id, kind, category, body, payload,
            status, decline_reason, permission_level, expires_at, created_at, read_at, answered_at, idempotency_key
          ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8::jsonb, 'pending', NULL, NULL, $9, $10, NULL, NULL, $11)`,
          [
            id,
            threadId,
            sender_id,
            recipient_id,
            kind,
            category,
            body,
            payload !== null && payload !== undefined ? JSON.stringify(payload) : null,
            expires_at,
            nowIso,
            idempotency_key ?? null,
          ]
        );

        const bumpRes = await client.query(
          'UPDATE bacheca_participants SET inbox_version = inbox_version + 1 WHERE id = $1 RETURNING signal_token, inbox_version',
          [recipient_id]
        );
        if (bumpRes.rows[0]) {
          pendingSignal = {
            signalToken: bumpRes.rows[0].signal_token,
            participantId: recipient_id,
            version: bumpRes.rows[0].inbox_version,
          };
        }

        await insertAudit(client, {
          actor_type: 'participant',
          actor_participant_id: sender_id,
          actor_label: sender_id,
          action: 'send',
          message_id: id,
          detail: {
            recipient_id,
            kind,
            category,
            thread_id: threadId,
            expires_at,
          },
          created_at: nowIso,
        });

        const responseBody = {
          id,
          thread_id: threadId,
          sender_id,
          recipient_id,
          kind,
          category,
          status: 'pending',
          expires_at,
          created_at: nowIso,
        };

        if (idempotency_key) {
          await storeIdempotencyWithClient(client, {
            participant_id: sender_id,
            endpoint,
            idempotency_key,
            request_hash,
            status_code: 201,
            response_body: responseBody,
            nowIso,
          });
        }

        return { statusCode: 201, body: responseBody };
      });
      if (pendingSignal) {
        cacheSignalVersion(pendingSignal.signalToken, pendingSignal.participantId, pendingSignal.version);
      }
      return result;
    },

    async listInbox({ participant_id, statuses, kind, limit, offset }) {
      const whereClauses = ['recipient_id = $1'];
      const params = [participant_id];

      if (statuses && statuses.length > 0) {
        params.push(statuses);
        whereClauses.push(`status = ANY($${params.length}::text[])`);
      }

      if (kind) {
        params.push(kind);
        whereClauses.push(`kind = $${params.length}`);
      }

      const whereSql = whereClauses.join(' AND ');
      const countRes = await pool.query(
        `SELECT COUNT(*)::int AS total FROM bacheca_messages WHERE ${whereSql}`,
        params
      );
      const total = Number(countRes.rows[0]?.total || 0);

      const listParams = [...params, limit, offset];
      const rowsRes = await pool.query(
        `SELECT ${MESSAGE_COLUMNS}
         FROM bacheca_messages
         WHERE ${whereSql}
         ORDER BY created_at DESC, id DESC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );

      const versionRes = await pool.query(
        'SELECT inbox_version FROM bacheca_participants WHERE id = $1 LIMIT 1',
        [participant_id]
      );
      const inbox_version = Number(versionRes.rows[0]?.inbox_version || 0);

      return {
        rows: rowsRes.rows.map(mapMessageRow),
        total,
        inbox_version,
      };
    },

    async findMessageForParticipant(id, participant_id) {
      const res = await pool.query(
        `SELECT ${MESSAGE_COLUMNS}
         FROM bacheca_messages
         WHERE id = $1 AND (sender_id = $2 OR recipient_id = $2)
         LIMIT 1`,
        [id, participant_id]
      );
      return mapMessageRow(res.rows[0]);
    },

    async ackMessage({ id, participant_id, nowIso }) {
      return withTransaction(pool, async (client) => {
        await expirePendingWithClient(client, nowIso);

        const existingRes = await client.query(
          `SELECT ${MESSAGE_COLUMNS}
           FROM bacheca_messages
           WHERE id = $1 AND (sender_id = $2 OR recipient_id = $2)
           LIMIT 1`,
          [id, participant_id]
        );
        const existing = mapMessageRow(existingRes.rows[0]);
        if (!existing) {
          throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
        }
        if (existing.recipient_id !== participant_id) {
          throw new BachecaError(403, 'FORBIDDEN', 'Only the recipient can acknowledge a message');
        }
        if (existing.status === 'read') {
          return existing;
        }
        if (existing.status !== 'pending') {
          throw new BachecaError(
            409,
            'INVALID_STATUS',
            `Cannot acknowledge message with status "${existing.status}"`
          );
        }

        const updatedRes = await client.query(
          `UPDATE bacheca_messages
           SET status = 'read', read_at = $2
           WHERE id = $1
           RETURNING ${MESSAGE_COLUMNS}`,
          [id, nowIso]
        );
        const updated = mapMessageRow(updatedRes.rows[0]);

        await insertAudit(client, {
          actor_type: 'participant',
          actor_participant_id: participant_id,
          actor_label: participant_id,
          action: 'ack',
          message_id: id,
          detail: { previous_status: 'pending', new_status: 'read' },
          created_at: nowIso,
        });

        return updated;
      });
    },

    async replyMessage({
      target_id,
      participant_id,
      body,
      payload,
      declined,
      decline_reason,
      idempotency_key,
      endpoint,
      request_hash,
      max_messages_per_thread,
      nowDate,
    }) {
      const nowIso = nowDate.toISOString();

      let pendingSignal = null;
      const result = await withTransaction(pool, async (client) => {
        await expirePendingWithClient(client, nowIso);

        if (idempotency_key) {
          const replay = await lookupIdempotencyWithClient(client, {
            participant_id,
            endpoint,
            idempotency_key,
            request_hash,
            nowIso,
          });
          if (replay) return replay;
        }

        const targetRes = await client.query(
          `SELECT ${MESSAGE_COLUMNS}
           FROM bacheca_messages
           WHERE id = $1 AND (sender_id = $2 OR recipient_id = $2)
           LIMIT 1`,
          [target_id, participant_id]
        );
        const target = mapMessageRow(targetRes.rows[0]);
        if (!target) {
          throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
        }
        if (target.kind === 'response') {
          throw new BachecaError(
            422,
            'CANNOT_REPLY_TO_RESPONSE',
            'Replies to a response message are prohibited to prevent agent loops'
          );
        }
        if (target.recipient_id !== participant_id) {
          throw new BachecaError(403, 'FORBIDDEN', 'Only the recipient can reply to this message');
        }
        if (target.kind === 'notification') {
          throw new BachecaError(
            422,
            'CANNOT_REPLY_TO_NOTIFICATION',
            'Notifications do not accept replies; use ack or send a new request'
          );
        }
        if (target.status !== 'pending' && target.status !== 'read') {
          throw new BachecaError(
            409,
            'INVALID_STATUS',
            `Cannot reply to request with status "${target.status}"`
          );
        }

        const countRes = await client.query(
          'SELECT COUNT(*)::int AS cnt FROM bacheca_messages WHERE thread_id = $1',
          [target.thread_id]
        );
        if (Number(countRes.rows[0]?.cnt || 0) >= max_messages_per_thread) {
          throw new BachecaError(
            422,
            'THREAD_LIMIT_EXCEEDED',
            `Thread has reached maximum of ${max_messages_per_thread} messages`
          );
        }

        const activeForm = await getOrCreateActiveForm(client, participant_id, nowIso);
        const effectivePerm = evaluateEffectivePermission(
          activeForm,
          target.category,
          target.sender_id,
          nowDate
        );

        const responseId = crypto.randomUUID();
        const targetNewStatus = declined ? 'declined' : 'answered';

        const respInsert = await client.query(
          `INSERT INTO bacheca_messages (
            id, thread_id, in_reply_to, sender_id, recipient_id, kind, category, body, payload,
            status, decline_reason, permission_level, expires_at, created_at, read_at, answered_at, idempotency_key
          ) VALUES (
            $1, $2, $3, $4, $5, 'response', $6, $7, $8::jsonb,
            'pending', $9, $10, NULL, $11, NULL, NULL, NULL
          )
          RETURNING ${MESSAGE_COLUMNS}`,
          [
            responseId,
            target.thread_id,
            target.id,
            participant_id,
            target.sender_id,
            target.category,
            body,
            payload !== null && payload !== undefined ? JSON.stringify(payload) : null,
            decline_reason,
            effectivePerm.effective_level,
            nowIso,
          ]
        );

        const targetUpdate = await client.query(
          `UPDATE bacheca_messages
           SET status = $2,
               decline_reason = $3,
               permission_level = $4,
               answered_at = $5,
               read_at = COALESCE(read_at, $5)
           WHERE id = $1
           RETURNING ${MESSAGE_COLUMNS}`,
          [
            target.id,
            targetNewStatus,
            decline_reason,
            effectivePerm.effective_level,
            nowIso,
          ]
        );

        const bumpRes = await client.query(
          'UPDATE bacheca_participants SET inbox_version = inbox_version + 1 WHERE id = $1 RETURNING signal_token, inbox_version',
          [target.sender_id]
        );
        if (bumpRes.rows[0]) {
          pendingSignal = {
            signalToken: bumpRes.rows[0].signal_token,
            participantId: target.sender_id,
            version: bumpRes.rows[0].inbox_version,
          };
        }

        await insertAudit(client, {
          actor_type: 'participant',
          actor_participant_id: participant_id,
          actor_label: participant_id,
          action: 'permission_decision',
          message_id: target.id,
          detail: {
            category: target.category,
            sender_id: target.sender_id,
            configured_level: effectivePerm.configured_level,
            effective_level: effectivePerm.effective_level,
            reason: effectivePerm.reason,
            requires_double_confirm: effectivePerm.requires_double_confirm,
            form_version: effectivePerm.form_version,
          },
          created_at: nowIso,
        });

        await insertAudit(client, {
          actor_type: 'participant',
          actor_participant_id: participant_id,
          actor_label: participant_id,
          action: 'reply',
          message_id: responseId,
          detail: {
            in_reply_to: target.id,
            thread_id: target.thread_id,
            recipient_id: target.sender_id,
            outcome: targetNewStatus,
            permission_level: effectivePerm.effective_level,
          },
          created_at: nowIso,
        });

        const bodyOut = {
          response: mapMessageRow(respInsert.rows[0]),
          request: mapMessageRow(targetUpdate.rows[0]),
          effective_permission: effectivePerm,
        };

        if (idempotency_key) {
          await storeIdempotencyWithClient(client, {
            participant_id,
            endpoint,
            idempotency_key,
            request_hash,
            status_code: 201,
            response_body: bodyOut,
            nowIso,
          });
        }

        return { statusCode: 201, body: bodyOut };
      });
      if (pendingSignal) {
        cacheSignalVersion(pendingSignal.signalToken, pendingSignal.participantId, pendingSignal.version);
      }
      return result;
    },

    async cancelMessage({ id, participant_id, nowIso }) {
      return withTransaction(pool, async (client) => {
        await expirePendingWithClient(client, nowIso);

        const existingRes = await client.query(
          `SELECT ${MESSAGE_COLUMNS}
           FROM bacheca_messages
           WHERE id = $1 AND (sender_id = $2 OR recipient_id = $2)
           LIMIT 1`,
          [id, participant_id]
        );
        const existing = mapMessageRow(existingRes.rows[0]);
        if (!existing) {
          throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
        }
        if (existing.sender_id !== participant_id) {
          throw new BachecaError(403, 'FORBIDDEN', 'Only the sender can cancel a message');
        }
        if (existing.kind === 'response' || existing.status !== 'pending') {
          throw new BachecaError(
            409,
            'INVALID_STATUS',
            `Only pending requests/notifications can be cancelled (current status: "${existing.status}")`
          );
        }

        const updatedRes = await client.query(
          `UPDATE bacheca_messages
           SET status = 'cancelled'
           WHERE id = $1
           RETURNING ${MESSAGE_COLUMNS}`,
          [id]
        );
        const updated = mapMessageRow(updatedRes.rows[0]);

        await insertAudit(client, {
          actor_type: 'participant',
          actor_participant_id: participant_id,
          actor_label: participant_id,
          action: 'cancel',
          message_id: id,
          detail: { recipient_id: existing.recipient_id, thread_id: existing.thread_id },
          created_at: nowIso,
        });

        return updated;
      });
    },

    async getThreadForParticipant(thread_id, participant_id) {
      const res = await pool.query(
        `SELECT ${MESSAGE_COLUMNS}
         FROM bacheca_messages
         WHERE thread_id = $1
         ORDER BY created_at ASC, id ASC`,
        [thread_id]
      );
      const rows = res.rows.map(mapMessageRow);
      const isParticipant = rows.some(
        (r) => r.sender_id === participant_id || r.recipient_id === participant_id
      );
      if (rows.length === 0 || !isParticipant) {
        return null;
      }
      return rows;
    },
  };
}
