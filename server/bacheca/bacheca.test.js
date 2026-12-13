import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';

import { createBachecaRouter } from './routes.js';
import { createBachecaStore } from './store.js';
import {
  DEFAULT_PERMISSION_RULES,
  addMonthsIso,
  cloneDefaultPermissionRules,
  evaluateEffectivePermission,
} from './permissions.js';
import { BachecaError } from './security.js';

/**
 * Store in-memory per test isolati senza dipendenza da PostgreSQL.
 */
function createMemoryBachecaStore(nowFn = Date.now) {
  let nextAuditId = 1;
  const participants = [];
  const apiKeys = [];
  const messages = [];
  const permissionForms = [];
  const auditLogs = [];
  const idempotencyKeys = [];

  function clone(v) {
    return structuredClone(v);
  }

  function stripKeyHash(k) {
    const copy = clone(k);
    delete copy.key_hash;
    return copy;
  }

  function getOrCreateForm(participantId, nowIso) {
    const active = permissionForms
      .filter((f) => f.participant_id === participantId && f.superseded_at === null)
      .sort((a, b) => b.version - a.version)[0];
    if (active) return clone(active);

    const created = {
      id: crypto.randomUUID(),
      participant_id: participantId,
      version: 1,
      rules: cloneDefaultPermissionRules(),
      accepted_by_owner: false,
      accepted_at: null,
      reconfirm_due_at: null,
      created_at: nowIso,
      superseded_at: null,
    };
    permissionForms.push(created);
    return clone(created);
  }

  function expirePendingInternal(nowIso) {
    let count = 0;
    for (const msg of messages) {
      if (
        (msg.status === 'pending' || msg.status === 'read') &&
        msg.kind !== 'response' &&
        msg.expires_at &&
        msg.expires_at <= nowIso
      ) {
        msg.status = 'expired';
        count += 1;
        auditLogs.push({
          id: nextAuditId++,
          actor_type: 'system',
          actor_participant_id: null,
          actor_label: 'expiry',
          action: 'expire',
          message_id: msg.id,
          detail: {
            sender_id: msg.sender_id,
            recipient_id: msg.recipient_id,
            thread_id: msg.thread_id,
          },
          created_at: nowIso,
        });
      }
    }
    return count;
  }

  function lookupIdempotencyInternal({ participant_id, endpoint, idempotency_key, request_hash, nowIso }) {
    const idx = idempotencyKeys.findIndex(
      (e) =>
        e.participant_id === participant_id &&
        e.endpoint === endpoint &&
        e.idempotency_key === idempotency_key
    );
    if (idx < 0) return null;
    const entry = idempotencyKeys[idx];
    if (entry.expires_at <= nowIso) {
      idempotencyKeys.splice(idx, 1);
      return null;
    }
    if (entry.request_hash !== request_hash) {
      throw new BachecaError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was already used with a different request payload'
      );
    }
    return {
      statusCode: entry.status_code,
      body: clone(entry.response_body),
    };
  }

  function storeIdempotencyInternal({
    participant_id,
    endpoint,
    idempotency_key,
    request_hash,
    status_code,
    response_body,
    nowIso,
  }) {
    const expiresAt = new Date(Date.parse(nowIso) + 24 * 60 * 60 * 1000).toISOString();
    const idx = idempotencyKeys.findIndex(
      (e) =>
        e.participant_id === participant_id &&
        e.endpoint === endpoint &&
        e.idempotency_key === idempotency_key
    );
    const rec = {
      participant_id,
      endpoint,
      idempotency_key,
      request_hash,
      status_code,
      response_body: clone(response_body),
      created_at: nowIso,
      expires_at: expiresAt,
    };
    if (idx >= 0) {
      idempotencyKeys[idx] = rec;
    } else {
      idempotencyKeys.push(rec);
    }
  }

  return {
    _state: { participants, apiKeys, messages, permissionForms, auditLogs, idempotencyKeys },

    async healthCheck() {
      return true;
    },

    async findAuthByKeyHash(keyHash) {
      const key = apiKeys.find((k) => k.key_hash === keyHash);
      if (!key) return null;
      const participant = participants.find((p) => p.id === key.participant_id);
      if (!participant) return null;
      return { key: clone(key), participant: clone(participant) };
    },

    async touchApiKeyLastUsed(keyId, nowIso) {
      const key = apiKeys.find((k) => k.id === keyId);
      if (key) key.last_used_at = nowIso;
    },

    async getSignalVersionByToken(signalToken) {
      const p = participants.find((row) => row.signal_token === signalToken && row.active);
      return p ? p.inbox_version : null;
    },

    async listActiveParticipantsPublic() {
      return participants
        .filter((p) => p.active)
        .slice()
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((p) => ({ id: p.id, display_name: p.display_name }));
    },

    async listAllParticipants() {
      return participants.map(clone);
    },

    async findParticipantById(id) {
      const p = participants.find((row) => row.id === id);
      return p ? clone(p) : null;
    },

    async createParticipant({ id, display_name, owner_name, signal_token, default_rules, nowIso }) {
      if (participants.some((p) => p.id === id)) {
        throw new BachecaError(409, 'PARTICIPANT_EXISTS', `Participant "${id}" already exists`);
      }
      const p = {
        id,
        display_name,
        owner_name,
        signal_token,
        inbox_version: 0,
        active: true,
        created_at: nowIso,
      };
      participants.push(p);
      permissionForms.push({
        id: crypto.randomUUID(),
        participant_id: id,
        version: 1,
        rules: clone(default_rules ?? cloneDefaultPermissionRules()),
        accepted_by_owner: false,
        accepted_at: null,
        reconfirm_due_at: null,
        created_at: nowIso,
        superseded_at: null,
      });
      auditLogs.push({
        id: nextAuditId++,
        actor_type: 'admin',
        actor_participant_id: null,
        actor_label: 'admin',
        action: 'participant_create',
        message_id: null,
        detail: { participant_id: id, display_name, owner_name },
        created_at: nowIso,
      });
      return clone(p);
    },

    async toggleParticipantActive(id, explicitActive, nowIso) {
      const p = participants.find((row) => row.id === id);
      if (!p) return null;
      p.active = explicitActive === undefined ? !p.active : Boolean(explicitActive);
      auditLogs.push({
        id: nextAuditId++,
        actor_type: 'admin',
        actor_participant_id: null,
        actor_label: 'admin',
        action: 'participant_toggle',
        message_id: null,
        detail: { participant_id: id, active: p.active },
        created_at: nowIso,
      });
      return clone(p);
    },

    async listApiKeys({ participant_id } = {}) {
      return apiKeys
        .filter((k) => !participant_id || k.participant_id === participant_id)
        .slice()
        .reverse()
        .map(stripKeyHash);
    },

    async countActiveKeysForParticipant(participantId) {
      return apiKeys.filter((k) => k.participant_id === participantId && !k.revoked_at).length;
    },

    async createApiKey({ id, participant_id, name, key_prefix, key_hash, scopes, nowIso }) {
      const row = {
        id,
        participant_id,
        name,
        key_prefix,
        key_hash,
        scopes: [...scopes],
        created_at: nowIso,
        last_used_at: null,
        revoked_at: null,
      };
      apiKeys.push(row);
      auditLogs.push({
        id: nextAuditId++,
        actor_type: 'admin',
        actor_participant_id: null,
        actor_label: 'admin',
        action: 'key_create',
        message_id: null,
        detail: { participant_id, key_id: id, key_name: name, key_prefix, scopes: [...scopes] },
        created_at: nowIso,
      });
      return stripKeyHash(row);
    },

    async revokeApiKey(keyId, nowIso) {
      const row = apiKeys.find((k) => k.id === keyId);
      if (!row) return null;
      if (!row.revoked_at) row.revoked_at = nowIso;
      auditLogs.push({
        id: nextAuditId++,
        actor_type: 'admin',
        actor_participant_id: null,
        actor_label: 'admin',
        action: 'key_revoke',
        message_id: null,
        detail: {
          participant_id: row.participant_id,
          key_id: row.id,
          key_name: row.name,
          key_prefix: row.key_prefix,
        },
        created_at: nowIso,
      });
      return stripKeyHash(row);
    },

    async listRecentAudit(limit = 50) {
      return auditLogs
        .slice()
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map(clone);
    },

    async writeAudit(entry) {
      auditLogs.push({
        id: nextAuditId++,
        actor_type: entry.actor_type,
        actor_participant_id: entry.actor_participant_id ?? null,
        actor_label: entry.actor_label,
        action: entry.action,
        message_id: entry.message_id ?? null,
        detail: clone(entry.detail ?? {}),
        created_at: entry.created_at ?? new Date(nowFn()).toISOString(),
      });
    },

    async getActivePermissionForm(participantId, nowIso) {
      return getOrCreateForm(participantId, nowIso);
    },

    async updatePermissionForm({ participant_id, rules, accepted_by_owner, nowIso }) {
      const prev = getOrCreateForm(participant_id, nowIso);
      const prevRef = permissionForms.find((f) => f.id === prev.id);
      if (prevRef) prevRef.superseded_at = nowIso;

      const nextRules = rules ?? prev.rules;
      const nextVersion = prev.version + 1;
      const acceptedAt = accepted_by_owner ? nowIso : null;
      const reconfirmDueAt = accepted_by_owner ? addMonthsIso(nowIso, 3) : null;
      const next = {
        id: crypto.randomUUID(),
        participant_id,
        version: nextVersion,
        rules: clone(nextRules),
        accepted_by_owner: Boolean(accepted_by_owner),
        accepted_at: acceptedAt,
        reconfirm_due_at: reconfirmDueAt,
        created_at: nowIso,
        superseded_at: null,
      };
      permissionForms.push(next);

      auditLogs.push({
        id: nextAuditId++,
        actor_type: 'participant',
        actor_participant_id: participant_id,
        actor_label: participant_id,
        action: 'form_update',
        message_id: null,
        detail: {
          previous_version: prev.version,
          new_version: nextVersion,
          accepted_by_owner: Boolean(accepted_by_owner),
          reconfirm_due_at: reconfirmDueAt,
          categories_count: Object.keys(nextRules).length,
        },
        created_at: nowIso,
      });

      return clone(next);
    },

    async expirePendingMessages(nowIso) {
      return expirePendingInternal(nowIso);
    },

    async lookupIdempotency(args) {
      return lookupIdempotencyInternal(args);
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
      if (idempotency_key) {
        const replay = lookupIdempotencyInternal({
          participant_id: sender_id,
          endpoint,
          idempotency_key,
          request_hash,
          nowIso,
        });
        if (replay) return replay;
      }

      const recipient = participants.find((p) => p.id === recipient_id);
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
        const threadMsgs = messages.filter((m) => m.thread_id === explicit_thread_id);
        if (threadMsgs.length === 0) {
          throw new BachecaError(404, 'NOT_FOUND', 'Thread not found');
        }
        const belongsToBoth = threadMsgs.some(
          (row) =>
            (row.sender_id === sender_id && row.recipient_id === recipient_id) ||
            (row.sender_id === recipient_id && row.recipient_id === sender_id)
        );
        if (!belongsToBoth) {
          throw new BachecaError(404, 'NOT_FOUND', 'Thread not found');
        }
        if (threadMsgs.length >= max_messages_per_thread) {
          throw new BachecaError(
            422,
            'THREAD_LIMIT_EXCEEDED',
            `Thread has reached maximum of ${max_messages_per_thread} messages`
          );
        }
      }

      const msg = {
        id,
        thread_id: threadId,
        in_reply_to: null,
        sender_id,
        recipient_id,
        kind,
        category,
        body,
        payload: payload ? clone(payload) : null,
        status: 'pending',
        decline_reason: null,
        permission_level: null,
        expires_at,
        created_at: nowIso,
        read_at: null,
        answered_at: null,
        idempotency_key: idempotency_key ?? null,
      };
      messages.push(msg);
      recipient.inbox_version += 1;

      auditLogs.push({
        id: nextAuditId++,
        actor_type: 'participant',
        actor_participant_id: sender_id,
        actor_label: sender_id,
        action: 'send',
        message_id: id,
        detail: { recipient_id, kind, category, thread_id: threadId, expires_at },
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
        storeIdempotencyInternal({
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
    },

    async listInbox({ participant_id, statuses, kind, limit, offset }) {
      let filtered = messages.filter((m) => m.recipient_id === participant_id);
      if (statuses && statuses.length > 0) {
        const set = new Set(statuses);
        filtered = filtered.filter((m) => set.has(m.status));
      }
      if (kind) {
        filtered = filtered.filter((m) => m.kind === kind);
      }
      filtered.sort((a, b) => b.created_at.localeCompare(a.created_at));
      const p = participants.find((row) => row.id === participant_id);
      return {
        rows: filtered.slice(offset, offset + limit).map((m) => {
          const copy = clone(m);
          delete copy.idempotency_key;
          return copy;
        }),
        total: filtered.length,
        inbox_version: p ? p.inbox_version : 0,
      };
    },

    async findMessageForParticipant(id, participant_id) {
      const m = messages.find(
        (row) => row.id === id && (row.sender_id === participant_id || row.recipient_id === participant_id)
      );
      if (!m) return null;
      const copy = clone(m);
      delete copy.idempotency_key;
      return copy;
    },

    async ackMessage({ id, participant_id, nowIso }) {
      expirePendingInternal(nowIso);
      const m = messages.find(
        (row) => row.id === id && (row.sender_id === participant_id || row.recipient_id === participant_id)
      );
      if (!m) throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
      if (m.recipient_id !== participant_id) {
        throw new BachecaError(403, 'FORBIDDEN', 'Only the recipient can acknowledge a message');
      }
      if (m.status === 'read') {
        const copy = clone(m);
        delete copy.idempotency_key;
        return copy;
      }
      if (m.status !== 'pending') {
        throw new BachecaError(
          409,
          'INVALID_STATUS',
          `Cannot acknowledge message with status "${m.status}"`
        );
      }
      m.status = 'read';
      m.read_at = nowIso;
      auditLogs.push({
        id: nextAuditId++,
        actor_type: 'participant',
        actor_participant_id: participant_id,
        actor_label: participant_id,
        action: 'ack',
        message_id: id,
        detail: { previous_status: 'pending', new_status: 'read' },
        created_at: nowIso,
      });
      const copy = clone(m);
      delete copy.idempotency_key;
      return copy;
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
      expirePendingInternal(nowIso);

      if (idempotency_key) {
        const replay = lookupIdempotencyInternal({
          participant_id,
          endpoint,
          idempotency_key,
          request_hash,
          nowIso,
        });
        if (replay) return replay;
      }

      const target = messages.find(
        (row) =>
          row.id === target_id &&
          (row.sender_id === participant_id || row.recipient_id === participant_id)
      );
      if (!target) throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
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

      const threadCount = messages.filter((m) => m.thread_id === target.thread_id).length;
      if (threadCount >= max_messages_per_thread) {
        throw new BachecaError(
          422,
          'THREAD_LIMIT_EXCEEDED',
          `Thread has reached maximum of ${max_messages_per_thread} messages`
        );
      }

      const activeForm = getOrCreateForm(participant_id, nowIso);
      const effectivePerm = evaluateEffectivePermission(
        activeForm,
        target.category,
        target.sender_id,
        nowDate
      );

      const responseId = crypto.randomUUID();
      const targetNewStatus = declined ? 'declined' : 'answered';

      const responseMsg = {
        id: responseId,
        thread_id: target.thread_id,
        in_reply_to: target.id,
        sender_id: participant_id,
        recipient_id: target.sender_id,
        kind: 'response',
        category: target.category,
        body,
        payload: payload ? clone(payload) : null,
        status: 'pending',
        decline_reason,
        permission_level: effectivePerm.effective_level,
        expires_at: null,
        created_at: nowIso,
        read_at: null,
        answered_at: null,
      };
      messages.push(responseMsg);

      target.status = targetNewStatus;
      target.decline_reason = decline_reason;
      target.permission_level = effectivePerm.effective_level;
      target.answered_at = nowIso;
      if (!target.read_at) target.read_at = nowIso;

      const origSender = participants.find((p) => p.id === target.sender_id);
      if (origSender) origSender.inbox_version += 1;

      auditLogs.push({
        id: nextAuditId++,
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

      auditLogs.push({
        id: nextAuditId++,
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

      const targetCopy = clone(target);
      delete targetCopy.idempotency_key;
      const bodyOut = {
        response: clone(responseMsg),
        request: targetCopy,
        effective_permission: effectivePerm,
      };

      if (idempotency_key) {
        storeIdempotencyInternal({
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
    },

    async cancelMessage({ id, participant_id, nowIso }) {
      expirePendingInternal(nowIso);
      const m = messages.find(
        (row) => row.id === id && (row.sender_id === participant_id || row.recipient_id === participant_id)
      );
      if (!m) throw new BachecaError(404, 'NOT_FOUND', 'Message not found');
      if (m.sender_id !== participant_id) {
        throw new BachecaError(403, 'FORBIDDEN', 'Only the sender can cancel a message');
      }
      if (m.kind === 'response' || m.status !== 'pending') {
        throw new BachecaError(
          409,
          'INVALID_STATUS',
          `Only pending requests/notifications can be cancelled (current status: "${m.status}")`
        );
      }
      m.status = 'cancelled';
      auditLogs.push({
        id: nextAuditId++,
        actor_type: 'participant',
        actor_participant_id: participant_id,
        actor_label: participant_id,
        action: 'cancel',
        message_id: id,
        detail: { recipient_id: m.recipient_id, thread_id: m.thread_id },
        created_at: nowIso,
      });
      const copy = clone(m);
      delete copy.idempotency_key;
      return copy;
    },

    async getThreadForParticipant(thread_id, participant_id) {
      const rows = messages
        .filter((m) => m.thread_id === thread_id)
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      const isParticipant = rows.some(
        (r) => r.sender_id === participant_id || r.recipient_id === participant_id
      );
      if (rows.length === 0 || !isParticipant) return null;
      return rows.map((m) => {
        const copy = clone(m);
        delete copy.idempotency_key;
        return copy;
      });
    },
  };
}

async function startTestApp({
  store,
  adminToken = 'test-bacheca-admin-token-123456',
  config,
  now = Date.now,
} = {}) {
  const memStore = store ?? createMemoryBachecaStore(now);
  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
  app.use('/api/bacheca', createBachecaRouter({ store: memStore, adminToken, config, now }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    store: memStore,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function apiJson(baseUrl, method, path, token, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json, headers: res.headers };
}

test('health, security headers, 404 JSON fallback e isolamento se tabelle PG 42P01 mancano', async () => {
  const srv = await startTestApp();
  try {
    const health = await apiJson(srv.baseUrl, 'GET', '/api/bacheca/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true });
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
    assert.ok(health.headers.get('content-security-policy'));

    const missingSignal = await apiJson(
      srv.baseUrl,
      'GET',
      `/api/bacheca/signal/${'a'.repeat(48)}`
    );
    assert.equal(missingSignal.status, 404);
    assert.equal(missingSignal.json.error.code, 'NOT_FOUND');
  } finally {
    await srv.close();
  }

  // Simula database senza migrations/bacheca.sql applicata (PG 42P01)
  const missingTablesPool = {
    async query() {
      const err = new Error('relation "bacheca_participants" does not exist');
      err.code = '42P01';
      throw err;
    },
    async connect() {
      throw new Error('should not connect on healthcheck');
    },
  };
  const pgStore = createBachecaStore(missingTablesPool);
  const srvMissingSchema = await startTestApp({ store: pgStore });
  try {
    // L'app catering esistente continua a rispondere normalmente
    const cateringHealth = await apiJson(srvMissingSchema.baseUrl, 'GET', '/api/health');
    assert.equal(cateringHealth.status, 200);
    assert.equal(cateringHealth.json.status, 'ok');

    // Gli endpoint bacheca rispondono 503 controllato, mai crash del server
    const bachecaHealth = await apiJson(srvMissingSchema.baseUrl, 'GET', '/api/bacheca/health');
    assert.equal(bachecaHealth.status, 503);
    assert.equal(bachecaHealth.json.error.code, 'BACHECA_SCHEMA_NOT_READY');
  } finally {
    await srvMissingSchema.close();
  }
});

test('admin auth fail-closed 503, partecipanti e ciclo di vita chiavi (hash-only, max 4, revoca)', async () => {
  const adminToken = 'super-admin-token-test-999';

  // Fail-closed 503 se ADMIN_API_TOKEN assente
  const srvNoToken = await startTestApp({ adminToken: '' });
  try {
    const res503 = await apiJson(
      srvNoToken.baseUrl,
      'GET',
      '/api/bacheca/admin/participants',
      'mock-jwt-token-123'
    );
    assert.equal(res503.status, 503);
    assert.equal(res503.json.error.code, 'ADMIN_TOKEN_NOT_CONFIGURED');
  } finally {
    await srvNoToken.close();
  }

  const srv = await startTestApp({ adminToken });
  try {
    // Token errato o assente -> 401
    assert.equal(
      (await apiJson(srv.baseUrl, 'GET', '/api/bacheca/admin/participants')).status,
      401
    );
    assert.equal(
      (await apiJson(srv.baseUrl, 'GET', '/api/bacheca/admin/participants', 'wrong-token')).status,
      401
    );

    // Creazione partecipanti + duplicato 409
    const pNick = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants', adminToken, {
      id: 'nick',
      display_name: 'Nick (Sebastiano)',
      owner_name: 'Sebastiano',
    });
    assert.equal(pNick.status, 201);
    assert.equal(pNick.json.participant.id, 'nick');
    assert.equal(pNick.json.participant.active, true);
    assert.match(pNick.json.participant.signal_token, /^[a-f0-9]{48}$/);

    const pDup = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants', adminToken, {
      id: 'nick',
      display_name: 'Duplicato',
      owner_name: 'Sebastiano',
    });
    assert.equal(pDup.status, 409);

    // Creazione chiave mostrata una sola volta + solo SHA-256 salvato
    const keyRes = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/bacheca/admin/participants/nick/keys',
      adminToken,
      { name: 'nick-main' }
    );
    assert.equal(keyRes.status, 201);
    const rawKey = keyRes.json.api_key;
    assert.ok(rawKey.startsWith('bmk_live_'));
    assert.equal(keyRes.json.key.key_hash, undefined);

    const storedKey = srv.store._state.apiKeys[0];
    assert.notEqual(storedKey.key_hash, rawKey);
    assert.equal(storedKey.key_hash.length, 64);

    // List chiavi non espone né rawKey né key_hash
    const listKeys = await apiJson(srv.baseUrl, 'GET', '/api/bacheca/admin/keys', adminToken);
    assert.equal(listKeys.status, 200);
    assert.equal(listKeys.json.data.length, 1);
    assert.equal(listKeys.json.data[0].key_hash, undefined);
    assert.equal(listKeys.json.max_active_keys_per_participant, 4);

    // Massimo 4 chiavi attive per partecipante -> 5a chiave 409
    const key2 = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants/nick/keys', adminToken, {
      name: 'nick-2',
    });
    assert.equal(key2.status, 201);
    const key3 = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants/nick/keys', adminToken, {
      name: 'nick-3',
    });
    assert.equal(key3.status, 201);
    const key4 = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants/nick/keys', adminToken, {
      name: 'nick-4',
    });
    assert.equal(key4.status, 201);
    const key5 = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/bacheca/admin/participants/nick/keys',
      adminToken,
      { name: 'nick-5' }
    );
    assert.equal(key5.status, 409);
    assert.equal(key5.json.error.code, 'MAX_KEYS_REACHED');

    // Toggle disattiva partecipante -> /me 401 e segnale 404; riattiva -> 200
    assert.equal((await apiJson(srv.baseUrl, 'GET', '/api/bacheca/me', rawKey)).status, 200);
    const toggleOff = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/bacheca/admin/participants/nick/toggle',
      adminToken
    );
    assert.equal(toggleOff.status, 200);
    assert.equal(toggleOff.json.participant.active, false);
    assert.equal((await apiJson(srv.baseUrl, 'GET', '/api/bacheca/me', rawKey)).status, 401);
    assert.equal(
      (
        await apiJson(
          srv.baseUrl,
          'GET',
          `/api/bacheca/signal/${pNick.json.participant.signal_token}`
        )
      ).status,
      404
    );

    await apiJson(srv.baseUrl, 'PATCH', '/api/bacheca/admin/participants/nick', adminToken, {
      active: true,
    });
    assert.equal((await apiJson(srv.baseUrl, 'GET', '/api/bacheca/me', rawKey)).status, 200);

    // Revoca immediata
    const rev = await apiJson(
      srv.baseUrl,
      'DELETE',
      `/api/bacheca/admin/keys/${keyRes.json.key.id}`,
      adminToken
    );
    assert.equal(rev.status, 200);
    assert.ok(rev.json.key.revoked_at);
    assert.equal((await apiJson(srv.baseUrl, 'GET', '/api/bacheca/me', rawKey)).status, 401);

    // Audit recente via admin
    const audit = await apiJson(srv.baseUrl, 'GET', '/api/bacheca/admin/audit?limit=10', adminToken);
    assert.equal(audit.status, 200);
    assert.ok(audit.json.data.length >= 4);
  } finally {
    await srv.close();
  }
});

test('messaggistica, segnale, isolamento 404, idempotenza, cancel, scadenza, anti-spoofing, segreti e thread cap', async () => {
  let fakeNowMs = Date.parse('2026-06-01T10:00:00.000Z');
  const adminToken = 'admin-token-msg-test';
  const srv = await startTestApp({ adminToken, now: () => fakeNowMs });

  try {
    const pNick = (
      await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants', adminToken, {
        id: 'nick',
        display_name: 'Nick (Sebastiano)',
        owner_name: 'Sebastiano',
      })
    ).json.participant;
    const pMamma = (
      await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants', adminToken, {
        id: 'mamma',
        display_name: 'Muse di Barbara',
        owner_name: 'Barbara',
      })
    ).json.participant;
    await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants', adminToken, {
      id: 'anna-grazia',
      display_name: 'Muse di Anna Grazia',
      owner_name: 'Anna Grazia',
    });

    const nickKey = (
      await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants/nick/keys', adminToken, {
        name: 'nick-main',
      })
    ).json.api_key;
    const mammaKey = (
      await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants/mamma/keys', adminToken, {
        name: 'mamma-main',
      })
    ).json.api_key;
    const annaKey = (
      await apiJson(
        srv.baseUrl,
        'POST',
        '/api/bacheca/admin/participants/anna-grazia/keys',
        adminToken,
        { name: 'anna-main' }
      )
    ).json.api_key;
    const readOnlyKey = (
      await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants/nick/keys', adminToken, {
        name: 'nick-ro',
        scopes: ['messages:read'],
      })
    ).json.api_key;

    // 401 con chiave mancante, chiave errata o chiave agent mck_live_
    assert.equal((await apiJson(srv.baseUrl, 'GET', '/api/bacheca/me')).status, 401);
    assert.equal(
      (await apiJson(srv.baseUrl, 'GET', '/api/bacheca/me', 'mck_live_12345678901234567890')).status,
      401
    );

    // 403 per scope mancante
    const forbiddenSend = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', readOnlyKey, {
      recipient_id: 'mamma',
      kind: 'request',
      category: 'info.cliente_telefono',
      body: 'Numero Elisa?',
    });
    assert.equal(forbiddenSend.status, 403);

    // /participants espone solo id e display_name
    const partList = await apiJson(srv.baseUrl, 'GET', '/api/bacheca/participants', nickKey);
    assert.equal(partList.status, 200);
    assert.equal(partList.json.data.length, 3);
    assert.deepEqual(Object.keys(partList.json.data[0]).sort(), ['display_name', 'id']);

    // Segnale pubblico restituisce SOLO { version }
    const sigInit = await apiJson(
      srv.baseUrl,
      'GET',
      `/api/bacheca/signal/${pMamma.signal_token}`
    );
    assert.equal(sigInit.status, 200);
    assert.deepEqual(sigInit.json, { version: 0 });

    // Anti-spoofing: sender / sender_id nel body rifiutato 422
    const spoof = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
      sender_id: 'anna-grazia',
      recipient_id: 'mamma',
      kind: 'request',
      category: 'info.cliente_telefono',
      body: 'Tentativo spoof',
    });
    assert.equal(spoof.status, 422);
    assert.equal(spoof.json.error.code, 'SENDER_FORBIDDEN');

    // Rifiuto segreti evidenti (422) ma OK URL Google Maps e numero di telefono
    for (const badBody of [
      'Usa Bearer abcdefghijklmnop',
      'Chiave bmk_live_1234567890abcdef123456',
      'Chiave mck_live_1234567890abcdef123456',
      'Ecco password=SuperSegreta123',
      'Token aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2',
    ]) {
      const sec = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
        recipient_id: 'mamma',
        kind: 'request',
        category: 'info.ordine',
        body: badBody,
      });
      assert.equal(sec.status, 422, `Atteso 422 per: ${badBody}`);
      assert.equal(sec.json.error.code, 'SECRET_DETECTED');
    }

    const reqPayload = {
      recipient_id: 'mamma',
      kind: 'request',
      category: 'info.cliente_telefono',
      body: 'Mi passi il numero di Elisa? Consegna qui https://maps.google.com/?q=45.4642,9.1900',
      payload: { cliente: 'Elisa' },
      expires_in_minutes: 30,
    };

    const send1 = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, reqPayload, {
      'Idempotency-Key': 'idem-1',
    });
    assert.equal(send1.status, 201);
    const msgId = send1.json.id;
    const threadId = send1.json.thread_id;
    assert.equal(msgId, threadId);

    // Segnale destinatario incrementato
    assert.deepEqual(
      (await apiJson(srv.baseUrl, 'GET', `/api/bacheca/signal/${pMamma.signal_token}`)).json,
      { version: 1 }
    );

    // Replay idempotente senza doppio invio né incremento version
    const sendReplay = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/bacheca/messages',
      nickKey,
      reqPayload,
      { 'Idempotency-Key': 'idem-1' }
    );
    assert.equal(sendReplay.status, 201);
    assert.equal(sendReplay.json.id, msgId);
    assert.deepEqual(
      (await apiJson(srv.baseUrl, 'GET', `/api/bacheca/signal/${pMamma.signal_token}`)).json,
      { version: 1 }
    );

    // Conflitto idempotenza 409
    const sendConflict = await apiJson(
      srv.baseUrl,
      'POST',
      '/api/bacheca/messages',
      nickKey,
      { ...reqPayload, body: 'Testo diverso' },
      { 'Idempotency-Key': 'idem-1' }
    );
    assert.equal(sendConflict.status, 409);

    // Isolamento 404 uniforme per partecipante terzo (anna-grazia)
    assert.equal(
      (await apiJson(srv.baseUrl, 'GET', `/api/bacheca/messages/${msgId}`, annaKey)).status,
      404
    );
    assert.equal(
      (await apiJson(srv.baseUrl, 'POST', `/api/bacheca/messages/${msgId}/ack`, annaKey)).status,
      404
    );
    assert.equal(
      (
        await apiJson(srv.baseUrl, 'POST', `/api/bacheca/messages/${msgId}/reply`, annaKey, {
          body: 'Intruso',
        })
      ).status,
      404
    );
    assert.equal(
      (await apiJson(srv.baseUrl, 'POST', `/api/bacheca/messages/${msgId}/cancel`, annaKey)).status,
      404
    );
    assert.equal(
      (await apiJson(srv.baseUrl, 'GET', `/api/bacheca/threads/${threadId}`, annaKey)).status,
      404
    );

    // Inbox paginata, ack, reply e thread
    const inbox = await apiJson(
      srv.baseUrl,
      'GET',
      '/api/bacheca/inbox?status=pending&limit=10&offset=0',
      mammaKey
    );
    assert.equal(inbox.status, 200);
    assert.equal(inbox.json.total, 1);
    assert.equal(inbox.json.data[0].id, msgId);
    assert.equal(inbox.json.data[0].effective_permission.effective_level, 'yellow');

    const ack = await apiJson(srv.baseUrl, 'POST', `/api/bacheca/messages/${msgId}/ack`, mammaKey);
    assert.equal(ack.status, 200);
    assert.equal(ack.json.status, 'read');

    // Non cancellabile dopo ack (409)
    assert.equal(
      (await apiJson(srv.baseUrl, 'POST', `/api/bacheca/messages/${msgId}/cancel`, nickKey)).status,
      409
    );

    const reply = await apiJson(
      srv.baseUrl,
      'POST',
      `/api/bacheca/messages/${msgId}/reply`,
      mammaKey,
      {
        body: 'Numero Elisa: +39 333 1234567',
        payload: { telefono: '+39 333 1234567' },
      }
    );
    assert.equal(reply.status, 201);
    assert.equal(reply.json.request.status, 'answered');
    assert.equal(reply.json.response.in_reply_to, msgId);
    assert.equal(reply.json.response.thread_id, threadId);

    // Segnale di nick incrementato
    assert.deepEqual(
      (await apiJson(srv.baseUrl, 'GET', `/api/bacheca/signal/${pNick.signal_token}`)).json,
      { version: 1 }
    );

    // Vietato rispondere a una response
    const replyToResp = await apiJson(
      srv.baseUrl,
      'POST',
      `/api/bacheca/messages/${reply.json.response.id}/reply`,
      nickKey,
      { body: 'Grazie' }
    );
    assert.equal(replyToResp.status, 422);
    assert.equal(replyToResp.json.error.code, 'CANNOT_REPLY_TO_RESPONSE');

    // Thread completo
    const thread = await apiJson(srv.baseUrl, 'GET', `/api/bacheca/threads/${threadId}`, nickKey);
    assert.equal(thread.status, 200);
    assert.equal(thread.json.messages.length, 2);

    // Reply declined
    const req2 = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
      recipient_id: 'mamma',
      kind: 'request',
      category: 'info.guadagni',
      body: 'Incassi del mese?',
    });
    const declined = await apiJson(
      srv.baseUrl,
      'POST',
      `/api/bacheca/messages/${req2.json.id}/reply`,
      mammaKey,
      {
        body: 'Non posso condividerlo ora',
        declined: true,
        decline_reason: 'Rifiuto proprietario',
      }
    );
    assert.equal(declined.status, 201);
    assert.equal(declined.json.request.status, 'declined');
    assert.equal(declined.json.request.decline_reason, 'Rifiuto proprietario');

    // Cancel pending dal mittente OK, da destinatario 403
    const req3 = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
      recipient_id: 'mamma',
      kind: 'request',
      category: 'info.agenda',
      body: 'Da annullare',
    });
    assert.equal(
      (await apiJson(srv.baseUrl, 'POST', `/api/bacheca/messages/${req3.json.id}/cancel`, mammaKey))
        .status,
      403
    );
    const cancelled = await apiJson(
      srv.baseUrl,
      'POST',
      `/api/bacheca/messages/${req3.json.id}/cancel`,
      nickKey
    );
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.status, 'cancelled');

    // Scadenza lazy avanzando l'orologio oltre 30 minuti
    const reqExp = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
      recipient_id: 'mamma',
      kind: 'request',
      category: 'info.prezzo',
      body: 'Prezzo torta?',
      expires_in_minutes: 30,
    });
    fakeNowMs += 31 * 60_000;
    const expRead = await apiJson(
      srv.baseUrl,
      'GET',
      `/api/bacheca/messages/${reqExp.json.id}`,
      mammaKey
    );
    assert.equal(expRead.status, 200);
    assert.equal(expRead.json.status, 'expired');
    assert.equal(
      (
        await apiJson(srv.baseUrl, 'POST', `/api/bacheca/messages/${reqExp.json.id}/reply`, mammaKey, {
          body: 'Tardi',
        })
      ).status,
      409
    );

    // Tetto 20 messaggi per thread
    const capReq = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
      recipient_id: 'mamma',
      kind: 'request',
      category: 'coordinamento.consegna',
      body: 'Msg 1',
    });
    const capThreadId = capReq.json.thread_id;
    for (let i = 2; i <= 20; i += 1) {
      const n = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
        recipient_id: 'mamma',
        kind: 'notification',
        category: 'coordinamento.avviso',
        body: `Notifica ${i}`,
        thread_id: capThreadId,
      });
      assert.equal(n.status, 201);
    }
    const overCap = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
      recipient_id: 'mamma',
      kind: 'notification',
      category: 'coordinamento.avviso',
      body: 'Notifica 21',
      thread_id: capThreadId,
    });
    assert.equal(overCap.status, 422);
    assert.equal(overCap.json.error.code, 'THREAD_LIMIT_EXCEEDED');

    // Audit senza contenuti dei messaggi né chiavi in chiaro
    const auditText = JSON.stringify(srv.store._state.auditLogs);
    assert.ok(!auditText.includes('333 1234567'));
    assert.ok(!auditText.includes(nickKey));
    assert.ok(!auditText.includes(mammaKey));
    const actions = new Set(srv.store._state.auditLogs.map((a) => a.action));
    for (const act of ['send', 'read', 'ack', 'reply', 'permission_decision', 'cancel', 'expire']) {
      assert.ok(actions.has(act), `Azione audit mancante: ${act}`);
    }
  } finally {
    await srv.close();
  }
});

test('permessi formulario precompilato, versionamento, cancellazioni sempre gialle CANCELLA e riconferma 3 mesi', async () => {
  let fakeNowMs = Date.parse('2026-01-01T10:00:00.000Z');
  const adminToken = 'admin-token-perm-test';
  const srv = await startTestApp({ adminToken, now: () => fakeNowMs });

  try {
    await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants', adminToken, {
      id: 'mamma',
      display_name: 'Muse di Barbara',
      owner_name: 'Barbara',
    });
    const mammaKey = (
      await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants/mamma/keys', adminToken, {
        name: 'mamma-main',
      })
    ).json.api_key;

    // 1. Formulario iniziale: elenco clienti e posizione realtime in verde nella config, rosso vuoto, ma non accettato -> tutto giallo
    const initialGet = await apiJson(srv.baseUrl, 'GET', '/api/bacheca/permissions', mammaKey);
    assert.equal(initialGet.status, 200);
    assert.equal(initialGet.json.version, 1);
    assert.equal(initialGet.json.accepted_by_owner, false);
    assert.equal(initialGet.json.rules['info.clienti_elenco'].default, 'green');
    assert.equal(initialGet.json.rules['info.posizione_proprietario'].default, 'green');
    const anyRed = Object.values(initialGet.json.rules).some((r) => r.default === 'red');
    assert.equal(anyRed, false);

    const effBefore = await apiJson(
      srv.baseUrl,
      'GET',
      '/api/bacheca/permissions/effective?category=info.clienti_elenco&sender_id=nick',
      mammaKey
    );
    assert.equal(effBefore.json.effective_level, 'yellow');
    assert.equal(effBefore.json.reason, 'not_accepted');

    // 2. Accettazione formulario con eccezione per mittente e tentativo di mettere ordini.cancella in verde
    const customRules = structuredClone(DEFAULT_PERMISSION_RULES);
    customRules['ordini.cancella'] = { default: 'green' };
    customRules['info.guadagni'] = { default: 'yellow', nick: 'green' };
    customRules['info.pubblica'] = { default: 'red' };

    const put = await apiJson(srv.baseUrl, 'PUT', '/api/bacheca/permissions', mammaKey, {
      accepted_by_owner: true,
      rules: customRules,
    });
    assert.equal(put.status, 200);
    assert.equal(put.json.version, 2);
    assert.equal(put.json.accepted_by_owner, true);
    assert.ok(put.json.reconfirm_due_at);

    // Versione 1 conservata con superseded_at
    assert.equal(srv.store._state.permissionForms.length, 2);
    assert.ok(srv.store._state.permissionForms[0].superseded_at);
    assert.equal(srv.store._state.permissionForms[1].superseded_at, null);

    // Elenco clienti & posizione realtime -> green
    for (const cat of ['info.clienti_elenco', 'info.posizione_proprietario']) {
      const r = await apiJson(
        srv.baseUrl,
        'GET',
        `/api/bacheca/permissions/effective?category=${cat}&sender_id=nick`,
        mammaKey
      );
      assert.equal(r.json.effective_level, 'green');
    }

    // Eccezione mittente
    const nickGuadagni = await apiJson(
      srv.baseUrl,
      'GET',
      '/api/bacheca/permissions/effective?category=info.guadagni&sender_id=nick',
      mammaKey
    );
    assert.equal(nickGuadagni.json.effective_level, 'green');
    assert.equal(nickGuadagni.json.reason, 'sender_exception');

    const annaGuadagni = await apiJson(
      srv.baseUrl,
      'GET',
      '/api/bacheca/permissions/effective?category=info.guadagni&sender_id=anna-grazia',
      mammaKey
    );
    assert.equal(annaGuadagni.json.effective_level, 'yellow');

    // Cancellazioni SEMPRE gialle con requires_double_confirm CANCELLA anche se regole dicono green
    for (const cat of ['ordini.cancella', 'preventivi.cancella', 'clienti.cancella', 'custom.delete']) {
      const c = await apiJson(
        srv.baseUrl,
        'GET',
        `/api/bacheca/permissions/effective?category=${cat}&sender_id=nick`,
        mammaKey
      );
      assert.equal(c.json.effective_level, 'yellow');
      assert.equal(c.json.reason, 'cancellation_always_yellow');
      assert.equal(c.json.requires_double_confirm, 'CANCELLA');
    }

    // Scadenza riconferma dopo 3 mesi -> tutto giallo
    fakeNowMs = Date.parse('2026-04-02T10:00:00.000Z');
    const afterExpiry = await apiJson(
      srv.baseUrl,
      'GET',
      '/api/bacheca/permissions/effective?category=info.clienti_elenco&sender_id=nick',
      mammaKey
    );
    assert.equal(afterExpiry.json.effective_level, 'yellow');
    assert.equal(afterExpiry.json.reason, 'reconfirm_expired');
    assert.equal(afterExpiry.json.reconfirm_expired, true);

    const redAfterExpiry = await apiJson(
      srv.baseUrl,
      'GET',
      '/api/bacheca/permissions/effective?category=info.pubblica&sender_id=nick',
      mammaKey
    );
    assert.equal(redAfterExpiry.json.effective_level, 'yellow');
    assert.equal(redAfterExpiry.json.reason, 'reconfirm_expired');
  } finally {
    await srv.close();
  }
});

test('rate limit 429 con Retry-After su segnale, send e read', async () => {
  const adminToken = 'admin-token-rl-test';
  const srv = await startTestApp({
    adminToken,
    config: {
      rateLimitSignalPerMinute: 2,
      rateLimitSendPerHour: 2,
      rateLimitReadPerHour: 2,
    },
  });

  try {
    await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants', adminToken, {
      id: 'nick',
      display_name: 'Nick',
      owner_name: 'Sebastiano',
    });
    const mamma = (
      await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants', adminToken, {
        id: 'mamma',
        display_name: 'Mamma',
        owner_name: 'Barbara',
      })
    ).json.participant;
    const nickKey = (
      await apiJson(srv.baseUrl, 'POST', '/api/bacheca/admin/participants/nick/keys', adminToken, {
        name: 'nick-main',
      })
    ).json.api_key;

    // Segnale: 2 OK, 3° -> 429
    assert.equal(
      (await apiJson(srv.baseUrl, 'GET', `/api/bacheca/signal/${mamma.signal_token}`)).status,
      200
    );
    assert.equal(
      (await apiJson(srv.baseUrl, 'GET', `/api/bacheca/signal/${mamma.signal_token}`)).status,
      200
    );
    const sig3 = await apiJson(srv.baseUrl, 'GET', `/api/bacheca/signal/${mamma.signal_token}`);
    assert.equal(sig3.status, 429);
    assert.ok(sig3.headers.get('retry-after'));

    // Send: 2 OK, 3° -> 429
    for (let i = 0; i < 2; i += 1) {
      const s = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
        recipient_id: 'mamma',
        kind: 'notification',
        category: 'coordinamento.avviso',
        body: `Avviso ${i}`,
      });
      assert.equal(s.status, 201);
    }
    const send3 = await apiJson(srv.baseUrl, 'POST', '/api/bacheca/messages', nickKey, {
      recipient_id: 'mamma',
      kind: 'notification',
      category: 'coordinamento.avviso',
      body: 'Avviso 3',
    });
    assert.equal(send3.status, 429);
    assert.ok(send3.headers.get('retry-after'));

    // Read: 2 OK, 3° -> 429
    assert.equal((await apiJson(srv.baseUrl, 'GET', '/api/bacheca/me', nickKey)).status, 200);
    assert.equal((await apiJson(srv.baseUrl, 'GET', '/api/bacheca/me', nickKey)).status, 200);
    const read3 = await apiJson(srv.baseUrl, 'GET', '/api/bacheca/me', nickKey);
    assert.equal(read3.status, 429);
    assert.ok(read3.headers.get('retry-after'));
  } finally {
    await srv.close();
  }
});

test('createBachecaStore non esegue query allo startup e usa solo tabelle bacheca_* parametrizzate', async () => {
  const queries = [];
  const mockPool = {
    async query(sql, params) {
      queries.push({ sql, params });
      return { rows: [] };
    },
    async connect() {
      throw new Error('not used in this test');
    },
  };

  const store = createBachecaStore(mockPool);
  assert.equal(queries.length, 0, 'Nessuna query deve essere eseguita alla creazione dello store');

  await store.findAuthByKeyHash('abc123');
  await store.getSignalVersionByToken('def456');
  await store.listActiveParticipantsPublic();

  assert.equal(queries.length, 3);
  assert.match(queries[0].sql, /bacheca_api_keys/);
  assert.match(queries[0].sql, /bacheca_participants/);
  assert.deepEqual(queries[0].params, ['abc123']);
  assert.match(queries[1].sql, /bacheca_participants/);
  assert.deepEqual(queries[1].params, ['def456']);
  assert.match(queries[2].sql, /bacheca_participants/);
});
