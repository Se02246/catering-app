import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';

import { createAdminAuthRouter } from './routes.js';
import { createAdminAuthMiddleware } from './middleware.js';
import { createAdminAuthStore } from './store.js';
import { SESSION_COOKIE_NAME } from './security.js';
import { createAgentKeysRouter } from '../agent/keys-routes.js';
import { createBachecaRouter } from '../bacheca/routes.js';

// ============================================================================
// Virtual ES256 WebAuthn Authenticator (usa Node crypto reale, verificato
// crittograficamente da @simplewebauthn/server senza mock!)
// ============================================================================
function cborEncodeUint(majorType, value) {
  const mt = majorType << 5;
  if (value < 24) return Buffer.from([mt | value]);
  if (value < 256) return Buffer.from([mt | 24, value]);
  const buf = Buffer.alloc(3);
  buf[0] = mt | 25;
  buf.writeUInt16BE(value, 1);
  return buf;
}

function cborEncodeNegInt(value) {
  return cborEncodeUint(1, -1 - value);
}

function cborEncodeBytes(buf) {
  return Buffer.concat([cborEncodeUint(2, buf.length), buf]);
}

function cborEncodeText(str) {
  const buf = Buffer.from(str, 'utf8');
  return Buffer.concat([cborEncodeUint(3, buf.length), buf]);
}

function cborEncodeMap(entries) {
  const parts = [cborEncodeUint(5, entries.length)];
  for (const [k, v] of entries) {
    parts.push(k, v);
  }
  return Buffer.concat(parts);
}

function createVirtualAuthenticator({
  rpID = 'musecatering.ordermaster.it',
  origin = 'https://musecatering.ordermaster.it',
  initialCounter = 0,
} = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const xBytes = Buffer.from(jwk.x, 'base64url');
  const yBytes = Buffer.from(jwk.y, 'base64url');
  const credentialIdBytes = crypto.randomBytes(32);
  const credentialId = credentialIdBytes.toString('base64url');
  let signCount = initialCounter;

  // COSE EC2 P-256 Public Key: {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
  const cosePublicKey = cborEncodeMap([
    [cborEncodeUint(0, 1), cborEncodeUint(0, 2)],
    [cborEncodeUint(0, 3), cborEncodeNegInt(-7)],
    [cborEncodeNegInt(-1), cborEncodeUint(0, 1)],
    [cborEncodeNegInt(-2), cborEncodeBytes(xBytes)],
    [cborEncodeNegInt(-3), cborEncodeBytes(yBytes)],
  ]);

  function makeRegistrationResponse(options, { overrideOrigin = origin, overrideRpId = rpID } = {}) {
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: options.challenge,
        origin: overrideOrigin,
        crossOrigin: false,
      }),
      'utf8'
    );

    const rpIdHash = crypto.createHash('sha256').update(overrideRpId, 'utf8').digest();
    const flags = Buffer.from([0x01 | 0x04 | 0x40]); // UP + UV + AT
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(signCount, 0);
    const aaguid = Buffer.alloc(16, 0);
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(credentialIdBytes.length, 0);

    const authData = Buffer.concat([
      rpIdHash,
      flags,
      counterBuf,
      aaguid,
      credIdLen,
      credentialIdBytes,
      cosePublicKey,
    ]);

    const attestationObject = cborEncodeMap([
      [cborEncodeText('fmt'), cborEncodeText('none')],
      [cborEncodeText('attStmt'), cborEncodeMap([])],
      [cborEncodeText('authData'), cborEncodeBytes(authData)],
    ]);

    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal'],
      },
    };
  }

  function makeAuthenticationResponse(
    options,
    { overrideOrigin = origin, overrideRpId = rpID, counterOverride } = {}
  ) {
    if (counterOverride !== undefined) {
      signCount = counterOverride;
    }

    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: options.challenge,
        origin: overrideOrigin,
        crossOrigin: false,
      }),
      'utf8'
    );

    const rpIdHash = crypto.createHash('sha256').update(overrideRpId, 'utf8').digest();
    const flags = Buffer.from([0x01 | 0x04]); // UP + UV
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(signCount, 0);
    const authData = Buffer.concat([rpIdHash, flags, counterBuf]);

    const clientDataHash = crypto.createHash('sha256').update(clientDataJSON).digest();
    const signedData = Buffer.concat([authData, clientDataHash]);
    const signature = crypto.sign('sha256', signedData, privateKey);

    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    };
  }

  return {
    credentialId,
    setCounter(next) {
      signCount = next;
    },
    makeRegistrationResponse,
    makeAuthenticationResponse,
  };
}

// ============================================================================
// In-Memory Store per test isolati senza PostgreSQL reale
// ============================================================================
function createMemoryAdminAuthStore({ legacyUsers = [], now = Date.now } = {}) {
  let nextAuditId = 1;
  const users = [];
  const passkeys = [];
  const loginCodes = [];
  const sessions = [];
  const challenges = [];
  const audits = [];
  const legacy = legacyUsers.map((u) => ({ ...u }));

  const clone = (v) => structuredClone(v);

  return {
    _state: { users, passkeys, loginCodes, sessions, challenges, audits },

    async findAdminByEmail(email) {
      const u = users.find((x) => x.email === email);
      return u ? clone(u) : null;
    },

    async findAdminById(id) {
      const u = users.find((x) => x.id === id);
      return u ? clone(u) : null;
    },

    async findAdminByWebAuthnUserId(webauthnUserId) {
      const u = users.find((x) => x.webauthn_user_id === webauthnUserId);
      return u ? clone(u) : null;
    },

    async createAdmin(data) {
      const existing = users.find((x) => x.email === data.email);
      if (existing) return clone(existing);
      const row = {
        id: data.id,
        email: data.email,
        display_name: data.display_name ?? null,
        webauthn_user_id: data.webauthn_user_id,
        role: data.role || 'admin',
        status: data.status || 'active',
        invited_by: data.invited_by ?? null,
        created_at: new Date(now()).toISOString(),
        last_login_at: null,
        disabled_at: null,
      };
      users.push(row);
      return clone(row);
    },

    async activateAdmin(id, nowIso) {
      const u = users.find((x) => x.id === id);
      if (!u) return null;
      u.status = 'active';
      u.disabled_at = null;
      u.last_login_at = u.last_login_at || nowIso;
      return clone(u);
    },

    async touchAdminLastLogin(id, nowIso) {
      const u = users.find((x) => x.id === id);
      if (u) u.last_login_at = nowIso;
    },

    async updateAdminStatus(id, status, disabledAt = null) {
      const u = users.find((x) => x.id === id);
      if (!u) return null;
      u.status = status;
      u.disabled_at = disabledAt;
      return clone(u);
    },

    async countActiveAdmins() {
      return users.filter((u) => u.status === 'active').length;
    },

    async listAdmins(nowIso) {
      return users.map((u) => ({
        ...clone(u),
        active_passkeys_count: passkeys.filter((p) => p.admin_user_id === u.id && !p.revoked_at).length,
        active_sessions_count: sessions.filter(
          (s) =>
            s.admin_user_id === u.id &&
            !s.revoked_at &&
            s.expires_at > nowIso &&
            s.idle_expires_at > nowIso
        ).length,
      }));
    },

    async countActivePasskeys() {
      return passkeys.filter((p) => {
        if (p.revoked_at) return false;
        const owner = users.find((u) => u.id === p.admin_user_id);
        return owner && owner.status !== 'disabled';
      }).length;
    },

    async listPasskeys({ adminUserId = null, includeRevoked = false } = {}) {
      return passkeys
        .filter((p) => (!adminUserId || p.admin_user_id === adminUserId) && (includeRevoked || !p.revoked_at))
        .map((p) => {
          const owner = users.find((u) => u.id === p.admin_user_id);
          const copy = clone(p);
          delete copy.public_key;
          return {
            ...copy,
            admin_email: owner?.email || null,
            admin_display_name: owner?.display_name || null,
          };
        });
    },

    async findActivePasskeyByCredentialId(credentialId) {
      const p = passkeys.find((x) => x.credential_id === credentialId && !x.revoked_at);
      return p ? clone(p) : null;
    },

    async findPasskeyById(id) {
      const p = passkeys.find((x) => x.id === id);
      return p ? clone(p) : null;
    },

    async createPasskey(data) {
      const row = {
        ...data,
        counter: Number(data.counter || 0),
        transports: Array.isArray(data.transports) ? [...data.transports] : [],
        created_at: new Date(now()).toISOString(),
        last_used_at: null,
        revoked_at: null,
        revoked_by: null,
      };
      passkeys.push(row);
      const out = clone(row);
      delete out.public_key;
      return out;
    },

    async updatePasskeyCounterAndLastUsed(id, newCounter, nowIso) {
      const p = passkeys.find((x) => x.id === id);
      if (p) {
        p.counter = Number(newCounter || 0);
        p.last_used_at = nowIso;
      }
    },

    async revokePasskey(id, revokedBy, nowIso) {
      const p = passkeys.find((x) => x.id === id && !x.revoked_at);
      if (!p) return null;
      p.revoked_at = nowIso;
      p.revoked_by = revokedBy;
      return { id: p.id, admin_user_id: p.admin_user_id, device_name: p.device_name, revoked_at: p.revoked_at };
    },

    async revokeAllPasskeysForUser(adminUserId, revokedBy, nowIso) {
      let count = 0;
      for (const p of passkeys) {
        if (p.admin_user_id === adminUserId && !p.revoked_at) {
          p.revoked_at = nowIso;
          p.revoked_by = revokedBy;
          count += 1;
        }
      }
      return count;
    },

    async invalidateActiveLoginCodesForUser(adminUserId, nowIso) {
      for (const c of loginCodes) {
        if (c.admin_user_id === adminUserId && !c.used_at && !c.invalidated_at) {
          c.invalidated_at = nowIso;
        }
      }
    },

    async createLoginCode(data) {
      const row = {
        ...data,
        attempts: 0,
        used_at: null,
        invalidated_at: null,
        created_at: new Date(now()).toISOString(),
      };
      loginCodes.push(row);
      return clone(row);
    },

    async findLatestActiveLoginCodeForUser(adminUserId, nowIso) {
      const matching = loginCodes
        .filter(
          (c) =>
            c.admin_user_id === adminUserId &&
            !c.used_at &&
            !c.invalidated_at &&
            c.expires_at > nowIso
        )
        .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return matching[0] ? clone(matching[0]) : null;
    },

    async incrementLoginCodeAttempt(id, nowIso) {
      const c = loginCodes.find((x) => x.id === id && !x.used_at && !x.invalidated_at);
      if (!c) return null;
      c.attempts += 1;
      if (c.attempts >= c.max_attempts) {
        c.invalidated_at = nowIso;
      }
      return { id: c.id, attempts: c.attempts, max_attempts: c.max_attempts, invalidated_at: c.invalidated_at };
    },

    async markLoginCodeUsed(id, nowIso) {
      const c = loginCodes.find(
        (x) => x.id === id && !x.used_at && !x.invalidated_at && x.expires_at > nowIso
      );
      if (!c) return null;
      c.used_at = nowIso;
      return { id: c.id, admin_user_id: c.admin_user_id, purpose: c.purpose, used_at: c.used_at };
    },

    async createSession(data) {
      const row = {
        ...data,
        created_at: new Date(now()).toISOString(),
        last_seen_at: new Date(now()).toISOString(),
        revoked_at: null,
      };
      sessions.push(row);
      const out = clone(row);
      delete out.token_hash;
      return out;
    },

    async findActiveSessionByTokenHash(tokenHash, nowIso) {
      const s = sessions.find(
        (x) =>
          x.token_hash === tokenHash &&
          !x.revoked_at &&
          x.expires_at > nowIso &&
          x.idle_expires_at > nowIso
      );
      if (!s) return null;
      const u = users.find((x) => x.id === s.admin_user_id && x.status !== 'disabled');
      if (!u) return null;
      return {
        ...clone(s),
        user_email: u.email,
        user_display_name: u.display_name,
        user_role: u.role,
        user_status: u.status,
        user_webauthn_user_id: u.webauthn_user_id,
      };
    },

    async touchSession(id, nowIso, newIdleExpiresAt) {
      const s = sessions.find((x) => x.id === id && !x.revoked_at);
      if (!s) return;
      s.last_seen_at = nowIso;
      s.idle_expires_at = newIdleExpiresAt < s.expires_at ? newIdleExpiresAt : s.expires_at;
    },

    async revokeSession(id, nowIso) {
      const s = sessions.find((x) => x.id === id && !x.revoked_at);
      if (!s) return null;
      s.revoked_at = nowIso;
      return { id: s.id, admin_user_id: s.admin_user_id, revoked_at: s.revoked_at };
    },

    async revokeSessionByTokenHash(tokenHash, nowIso) {
      const s = sessions.find((x) => x.token_hash === tokenHash && !x.revoked_at);
      if (!s) return null;
      s.revoked_at = nowIso;
      return { id: s.id, admin_user_id: s.admin_user_id, revoked_at: s.revoked_at };
    },

    async revokeAllSessionsForUser(adminUserId, nowIso, { exceptSessionId = null } = {}) {
      let count = 0;
      for (const s of sessions) {
        if (s.admin_user_id === adminUserId && !s.revoked_at && s.id !== exceptSessionId) {
          s.revoked_at = nowIso;
          count += 1;
        }
      }
      return count;
    },

    async revokeAllSessions(nowIso, { exceptSessionId = null } = {}) {
      let count = 0;
      for (const s of sessions) {
        if (!s.revoked_at && s.id !== exceptSessionId) {
          s.revoked_at = nowIso;
          count += 1;
        }
      }
      return count;
    },

    async listActiveSessions(nowIso, { adminUserId = null } = {}) {
      return sessions
        .filter(
          (s) =>
            !s.revoked_at &&
            s.expires_at > nowIso &&
            s.idle_expires_at > nowIso &&
            (!adminUserId || s.admin_user_id === adminUserId)
        )
        .map((s) => {
          const u = users.find((x) => x.id === s.admin_user_id);
          const out = clone(s);
          delete out.token_hash;
          delete out.csrf_token;
          return { ...out, admin_email: u?.email || null };
        });
    },

    async createChallenge(data) {
      const row = { ...data, used_at: null, created_at: new Date(now()).toISOString() };
      challenges.push(row);
      return clone(row);
    },

    async consumeChallenge({ id, purpose, admin_user_id = null, nowIso }) {
      const c = challenges.find(
        (x) =>
          x.id === id &&
          x.purpose === purpose &&
          !x.used_at &&
          x.expires_at > nowIso &&
          (admin_user_id === null || admin_user_id === undefined || x.admin_user_id === admin_user_id)
      );
      if (!c) return null;
      c.used_at = nowIso;
      return clone(c);
    },

    async writeAuditLog(entry) {
      audits.unshift({
        id: nextAuditId++,
        ...clone(entry),
        created_at: new Date(now()).toISOString(),
      });
    },

    async listAuditLogs({ limit = 50 } = {}) {
      return audits.slice(0, limit).map(clone);
    },

    async findLegacyUserByUsername(username) {
      const u = legacy.find((x) => x.username === username);
      return u ? clone(u) : null;
    },
  };
}

// Minimal stub stores per testare interoperabilità con /api/agent-keys e /api/bacheca/admin
function createMinimalAgentStore() {
  const keys = [];
  let id = 1;
  return {
    async listApiKeys() {
      return keys.map((row) => {
        const copy = { ...row };
        delete copy.key_hash;
        return copy;
      });
    },
    async countActiveApiKeys() {
      return keys.filter((k) => !k.revoked_at).length;
    },
    async createApiKey(data) {
      const row = { id: id++, ...data, created_at: new Date().toISOString(), last_used_at: null, revoked_at: null };
      keys.push(row);
      const { key_hash: _ignored, ...pub } = row;
      return pub;
    },
    async revokeApiKey(targetId) {
      const k = keys.find((x) => x.id === targetId);
      if (!k) return null;
      k.revoked_at = new Date().toISOString();
      const { key_hash: _ignored, ...pub } = k;
      return pub;
    },
    async writeAuditLog() {},
  };
}

function createMinimalBachecaStore() {
  const participants = [];
  return {
    async healthCheck() {},
    async listAllParticipants() {
      return participants;
    },
    async createParticipant(data) {
      const row = { ...data, active: true, inbox_version: 0, created_at: new Date().toISOString() };
      participants.push(row);
      return row;
    },
    async writeAuditLog() {},
  };
}

// ============================================================================
// Harness HTTP di test
// ============================================================================
async function createTestServer(options = {}) {
  let currentNow = options.startTime ?? Date.parse('2026-06-01T10:00:00.000Z');
  const now = () => currentNow;
  const advanceMs = (ms) => {
    currentNow += ms;
  };

  const sentEmails = [];
  const sendEmail = async (payload) => {
    sentEmails.push(payload);
    return { sent: true, messageId: `msg-${sentEmails.length}` };
  };

  const store =
    options.store ||
    createMemoryAdminAuthStore({
      legacyUsers: options.legacyUsers ?? [{ id: 1, username: 'admin', password_hash: 'legacy-secret-pass' }],
      now,
    });

  const config = {
    adminEmails: options.adminEmails ?? ['sebastiano@musecatering.it'],
    rpID: options.rpID ?? 'musecatering.ordermaster.it',
    rpName: 'Muse Catering Admin',
    webauthnOrigins: options.webauthnOrigins ?? ['https://musecatering.ordermaster.it'],
    hmacSecret: options.hmacSecret ?? 'test-hmac-secret-very-strong-32-bytes',
    legacyLoginFlag: options.legacyLoginFlag ?? 'auto',
    antiEnumerationDelayMs: 0,
    forceSecureCookie: true,
    ...(options.config || {}),
  };

  const authMiddleware = createAdminAuthMiddleware({ store, config, now });
  const authRouter = createAdminAuthRouter({
    store,
    middleware: authMiddleware,
    config,
    now,
    sendEmail,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);

  // Rotta protetta rappresentativa (come products/settings/quotes admin)
  const requireFull = authMiddleware.requireAdmin({ allowedScopes: ['full'], checkCsrf: true });
  app.post('/api/protected-mutation', requireFull, (req, res) => {
    res.json({ ok: true, actor: req.adminUser.email });
  });
  app.get('/api/protected-read', requireFull, (req, res) => {
    res.json({ ok: true, actor: req.adminUser.email });
  });

  // Interoperabilità agent-keys e bacheca/admin
  app.use(
    '/api/agent-keys',
    createAgentKeysRouter({
      store: createMinimalAgentStore(),
      adminToken: options.adminApiToken !== undefined ? options.adminApiToken : 'server-to-server-secret',
      authenticateAdminSession: authMiddleware.authenticateAdminSession,
      now,
    })
  );
  app.use(
    '/api/bacheca',
    createBachecaRouter({
      store: createMinimalBachecaStore(),
      adminToken: options.adminApiToken !== undefined ? options.adminApiToken : 'server-to-server-secret',
      authenticateAdminSession: authMiddleware.authenticateAdminSession,
      now,
    })
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function req(method, path, { body, headers = {}, cookie, csrf, origin } = {}) {
    const reqHeaders = { ...headers };
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (cookie) {
      reqHeaders.Cookie = cookie;
    }
    if (csrf) {
      reqHeaders['X-CSRF-Token'] = csrf;
    }
    if (origin) {
      reqHeaders.Origin = origin;
    }
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, setCookies, json, text };
  }

  function extractSessionCookie(res) {
    const raw = (res.setCookies || []).find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    if (!raw) return null;
    return raw.split(';')[0];
  }

  async function close() {
    await new Promise((resolve) => server.close(resolve));
  }

  return { baseUrl, store, sentEmails, now, advanceMs, req, extractSessionCookie, close };
}

// ============================================================================
// TEST 1: Anti-enumerazione e rate limit (1/min, 5/ora) su richiesta codice email
// ============================================================================
test('Anti-enumerazione, hash-only codice email e rate limit invio (1/min e 5/ora)', async () => {
  const ctx = await createTestServer();
  try {
    // Email sconosciuta: risposta 200 identica, nessuna email inviata
    const unknownRes = await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'intruso@example.com' },
      headers: { 'x-forwarded-for': '203.0.113.10' },
    });
    assert.equal(unknownRes.status, 200);
    assert.equal(ctx.sentEmails.length, 0);

    // Email autorizzata da ADMIN_EMAIL: auto-seed owner + risposta identica + email inviata
    const validRes = await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'SEBASTIANO@musecatering.it' },
      headers: { 'x-forwarded-for': '203.0.113.11' },
    });
    assert.equal(validRes.status, 200);
    assert.deepEqual(validRes.json, unknownRes.json);
    assert.equal(ctx.sentEmails.length, 1);
    assert.equal(ctx.sentEmails[0].to, 'sebastiano@musecatering.it');
    assert.match(ctx.sentEmails[0].code, /^\d{6}$/);

    // Verifica hash-only nel DB: il codice in chiaro non appare mai in admin_login_codes né in audit
    const storedCode = ctx.store._state.loginCodes[0];
    assert.ok(storedCode.code_hash && storedCode.code_salt);
    assert.notEqual(storedCode.code_hash, ctx.sentEmails[0].code);
    assert.ok(!JSON.stringify(ctx.store._state.loginCodes).includes(ctx.sentEmails[0].code));
    assert.ok(!JSON.stringify(ctx.store._state.audits).includes(ctx.sentEmails[0].code));

    // Rate limit 1/minuto per IP+email
    const secondSameMin = await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'sebastiano@musecatering.it' },
      headers: { 'x-forwarded-for': '203.0.113.11' },
    });
    assert.equal(secondSameMin.status, 429);
    assert.ok(Number(secondSameMin.headers.get('retry-after')) >= 1);

    // Altre 4 richieste a distanza di 2 minuti ciascuna -> 5 totali nell'ora permesse
    for (let i = 0; i < 4; i += 1) {
      ctx.advanceMs(2 * 60_000);
      const r = await ctx.req('POST', '/api/auth/email-code/request', {
        body: { email: 'sebastiano@musecatering.it' },
        headers: { 'x-forwarded-for': '203.0.113.11' },
      });
      assert.equal(r.status, 200);
    }

    // 6a richiesta entro 1 ora -> 429 RATE_LIMIT_EXCEEDED
    ctx.advanceMs(2 * 60_000);
    const sixthWithinHour = await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'sebastiano@musecatering.it' },
      headers: { 'x-forwarded-for': '203.0.113.11' },
    });
    assert.equal(sixthWithinHour.status, 429);
    assert.equal(sixthWithinHour.json.error.code, 'RATE_LIMIT_EXCEEDED');
  } finally {
    await ctx.close();
  }
});

// ============================================================================
// TEST 2: Codice email scaduto, troppi tentativi (max 5), blocco progressivo e riuso bloccato
// ============================================================================
test('Codice email: scadenza 10 min, max 5 tentativi, blocco progressivo e consumo monouso', async () => {
  const ctx = await createTestServer();
  try {
    // 1. Scadenza dopo 10 minuti
    await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'sebastiano@musecatering.it' },
      headers: { 'x-forwarded-for': '198.51.100.1' },
    });
    const firstCode = ctx.sentEmails.at(-1).code;
    ctx.advanceMs(10 * 60_000 + 1000);

    const expiredRes = await ctx.req('POST', '/api/auth/email-code/verify', {
      body: { email: 'sebastiano@musecatering.it', code: firstCode },
      headers: { 'x-forwarded-for': '198.51.100.1' },
    });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.json.error.code, 'INVALID_CODE');

    // 2. Max 5 tentativi poi codice invalidato + blocco progressivo
    ctx.advanceMs(2 * 60_000);
    await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'sebastiano@musecatering.it' },
      headers: { 'x-forwarded-for': '198.51.100.2' },
    });
    const secondCode = ctx.sentEmails.at(-1).code;
    const wrongCode = secondCode === '000000' ? '111111' : '000000';

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const r = await ctx.req('POST', '/api/auth/email-code/verify', {
        body: { email: 'sebastiano@musecatering.it', code: wrongCode },
        headers: { 'x-forwarded-for': '198.51.100.2' },
      });
      assert.equal(r.status, 401);
      // Al 3° e 4° fallimento scatta il blocco progressivo di 15s; al 5° scatta 60s
      if (attempt === 3) {
        const lockedRes = await ctx.req('POST', '/api/auth/email-code/verify', {
          body: { email: 'sebastiano@musecatering.it', code: secondCode },
          headers: { 'x-forwarded-for': '198.51.100.2' },
        });
        assert.equal(lockedRes.status, 429);
        assert.equal(lockedRes.json.error.code, 'TOO_MANY_ATTEMPTS');
        ctx.advanceMs(20_000);
      }
      if (attempt === 4) {
        ctx.advanceMs(20_000);
      }
      if (attempt === 5) {
        ctx.advanceMs(65_000);
      }
    }

    // Anche con il codice corretto dopo 5 fallimenti il codice è invalidato
    const afterFiveRes = await ctx.req('POST', '/api/auth/email-code/verify', {
      body: { email: 'sebastiano@musecatering.it', code: secondCode },
      headers: { 'x-forwarded-for': '198.51.100.2' },
    });
    assert.equal(afterFiveRes.status, 401);

    // 3. Consumo monouso -> sessione limitata passkey_setup, riuso negato
    ctx.advanceMs(2 * 60_000);
    await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'sebastiano@musecatering.it' },
      headers: { 'x-forwarded-for': '198.51.100.3' },
    });
    const validCode = ctx.sentEmails.at(-1).code;
    const okRes = await ctx.req('POST', '/api/auth/email-code/verify', {
      body: { email: 'sebastiano@musecatering.it', code: validCode },
      headers: { 'x-forwarded-for': '198.51.100.3' },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.scope, 'passkey_setup');
    assert.equal(okRes.json.requires_passkey_setup, true);

    // Verifica attributi cookie sicuri
    const setCookieHeader = okRes.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    assert.ok(setCookieHeader.includes('HttpOnly'));
    assert.ok(setCookieHeader.includes('Secure'));
    assert.ok(setCookieHeader.includes('SameSite=Lax'));

    // Sessione passkey_setup NON può accedere alle rotte admin piene
    const setupCookie = ctx.extractSessionCookie(okRes);
    const blockedFull = await ctx.req('GET', '/api/protected-read', { cookie: setupCookie });
    assert.equal(blockedFull.status, 403);
    assert.equal(blockedFull.json.error.code, 'PASSKEY_SETUP_REQUIRED');

    // Riuso dello stesso codice -> 401
    const replayRes = await ctx.req('POST', '/api/auth/email-code/verify', {
      body: { email: 'sebastiano@musecatering.it', code: validCode },
      headers: { 'x-forwarded-for': '198.51.100.3' },
    });
    assert.equal(replayRes.status, 401);
  } finally {
    await ctx.close();
  }
});

// ============================================================================
// TEST 3: WebAuthn reale (registrazione, upgrade sessione, login, replay,
//         origin/RP ID errati, counter anti-clone e legacy disattivato dopo prima passkey)
// ============================================================================
test('WebAuthn reale: registrazione, upgrade sessione, login, anti-clone counter e disattivazione legacy', async () => {
  const ctx = await createTestServer();
  try {
    // Prima della prima passkey: login legacy attivo ma NON restituisce ADMIN_API_TOKEN!
    const legacyOk = await ctx.req('POST', '/api/auth/login', {
      body: { username: 'admin', password: 'legacy-secret-pass' },
    });
    assert.equal(legacyOk.status, 200);
    assert.equal(legacyOk.json.success, true);
    assert.equal(legacyOk.json.token, undefined);
    assert.ok(!legacyOk.text.includes('server-to-server-secret'));
    assert.ok(!legacyOk.text.includes('mock-jwt-token-123'));

    // Flusso codice email -> sessione passkey_setup -> registrazione passkey reale -> upgrade a full
    await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'sebastiano@musecatering.it' },
    });
    const code = ctx.sentEmails.at(-1).code;
    const verifyRes = await ctx.req('POST', '/api/auth/email-code/verify', {
      body: { email: 'sebastiano@musecatering.it', code },
    });
    const setupCookie = ctx.extractSessionCookie(verifyRes);
    const setupCsrf = verifyRes.json.csrf_token;

    // Richiesta opzioni registrazione Passkey
    const regOptRes = await ctx.req('POST', '/api/auth/passkey/register/options', {
      cookie: setupCookie,
      csrf: setupCsrf,
      origin: 'https://musecatering.ordermaster.it',
      body: {},
    });
    assert.equal(regOptRes.status, 200);
    assert.ok(regOptRes.json.challenge_id);
    assert.equal(regOptRes.json.options.rp.id, 'musecatering.ordermaster.it');

    // Challenge salvata SOLO come hash nel DB
    assert.ok(!JSON.stringify(ctx.store._state.challenges).includes(regOptRes.json.options.challenge));

    // Autenticatore virtuale ES256 firma la registrazione
    const authenticator = createVirtualAuthenticator({ initialCounter: 1 });
    const attestation = authenticator.makeRegistrationResponse(regOptRes.json.options);

    const regVerRes = await ctx.req('POST', '/api/auth/passkey/register/verify', {
      cookie: setupCookie,
      csrf: setupCsrf,
      origin: 'https://musecatering.ordermaster.it',
      body: {
        challenge_id: regOptRes.json.challenge_id,
        response: attestation,
        device_name: 'MacBook Sebastiano',
      },
    });
    assert.equal(regVerRes.status, 201);
    assert.equal(regVerRes.json.upgraded_to_full_session, true);
    assert.equal(regVerRes.json.scope, 'full');

    // Vecchio cookie passkey_setup revocato dopo rotazione
    const oldCookieCheck = await ctx.req('GET', '/api/protected-read', { cookie: setupCookie });
    assert.equal(oldCookieCheck.status, 401);

    // Nuovo cookie full funziona sulle rotte protette
    const fullCookie = ctx.extractSessionCookie(regVerRes);
    const fullRead = await ctx.req('GET', '/api/protected-read', { cookie: fullCookie });
    assert.equal(fullRead.status, 200);
    assert.equal(fullRead.json.actor, 'sebastiano@musecatering.it');

    // Appena esiste 1 passkey, il login legacy viene DISATTIVATO AUTOMATICAMENTE!
    const legacyBlocked = await ctx.req('POST', '/api/auth/login', {
      body: { username: 'admin', password: 'legacy-secret-pass' },
    });
    assert.equal(legacyBlocked.status, 403);
    assert.equal(legacyBlocked.json.error.code, 'LEGACY_LOGIN_DISABLED');

    // Login con Passkey (discoverable, senza email) con counter crescente (2 > 1) -> OK
    const loginOpt1 = await ctx.req('POST', '/api/auth/passkey/login/options', { body: {} });
    assert.equal(loginOpt1.status, 200);
    const assertionOk = authenticator.makeAuthenticationResponse(loginOpt1.json.options, {
      counterOverride: 2,
    });
    const loginVer1 = await ctx.req('POST', '/api/auth/passkey/login/verify', {
      body: { challenge_id: loginOpt1.json.challenge_id, response: assertionOk },
    });
    assert.equal(loginVer1.status, 200);
    assert.equal(loginVer1.json.user.email, 'sebastiano@musecatering.it');

    // Replay della stessa challenge -> 401 CHALLENGE_INVALID
    const replayChallenge = await ctx.req('POST', '/api/auth/passkey/login/verify', {
      body: { challenge_id: loginOpt1.json.challenge_id, response: assertionOk },
    });
    assert.equal(replayChallenge.status, 401);
    assert.equal(replayChallenge.json.error.code, 'CHALLENGE_INVALID');

    // Origin errato -> 401
    const loginOptBadOrigin = await ctx.req('POST', '/api/auth/passkey/login/options', { body: {} });
    const badOriginAssertion = authenticator.makeAuthenticationResponse(
      loginOptBadOrigin.json.options,
      { overrideOrigin: 'https://evil-phishing.example', counterOverride: 3 }
    );
    const badOriginRes = await ctx.req('POST', '/api/auth/passkey/login/verify', {
      body: { challenge_id: loginOptBadOrigin.json.challenge_id, response: badOriginAssertion },
    });
    assert.equal(badOriginRes.status, 401);

    // Counter anti-clone: stored counter è 2, invio counter 2 (non cresce) -> 401 PASSKEY_COUNTER_ANOMALY + audit
    const loginOptClone = await ctx.req('POST', '/api/auth/passkey/login/options', { body: {} });
    const cloneAssertion = authenticator.makeAuthenticationResponse(loginOptClone.json.options, {
      counterOverride: 2,
    });
    const cloneRes = await ctx.req('POST', '/api/auth/passkey/login/verify', {
      body: { challenge_id: loginOptClone.json.challenge_id, response: cloneAssertion },
    });
    assert.equal(cloneRes.status, 401);
    assert.equal(cloneRes.json.error.code, 'PASSKEY_COUNTER_ANOMALY');
    assert.ok(ctx.store._state.audits.some((a) => a.event_type === 'passkey_clone_suspected'));
  } finally {
    await ctx.close();
  }
});

// ============================================================================
// TEST 4: CSRF, Origin, Session Expiry (idle & absolute), Invito e Revoche
// ============================================================================
test('CSRF, invito nuovo admin, revoca passkey/sessione e scadenza sessione (idle e assoluta)', async () => {
  const ctx = await createTestServer({ legacyLoginFlag: 'off' });
  try {
    // ADMIN_LEGACY_LOGIN=off blocca legacy anche con 0 passkey
    const legacyOff = await ctx.req('POST', '/api/auth/login', {
      body: { username: 'admin', password: 'legacy-secret-pass' },
    });
    assert.equal(legacyOff.status, 403);

    // Owner si registra con codice + passkey (counter=0 come passkey sincronizzata cloud)
    await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'sebastiano@musecatering.it' },
    });
    const ownerVerify = await ctx.req('POST', '/api/auth/email-code/verify', {
      body: { email: 'sebastiano@musecatering.it', code: ctx.sentEmails.at(-1).code },
    });
    const setupCookie = ctx.extractSessionCookie(ownerVerify);
    const setupCsrf = ownerVerify.json.csrf_token;
    const ownerAuth = createVirtualAuthenticator({ initialCounter: 0 });
    const regOpt = await ctx.req('POST', '/api/auth/passkey/register/options', {
      cookie: setupCookie,
      csrf: setupCsrf,
      body: {},
    });
    const regVer = await ctx.req('POST', '/api/auth/passkey/register/verify', {
      cookie: setupCookie,
      csrf: setupCsrf,
      body: {
        challenge_id: regOpt.json.challenge_id,
        response: ownerAuth.makeRegistrationResponse(regOpt.json.options),
        device_name: 'iPhone Cloud',
      },
    });
    const ownerCookie = ctx.extractSessionCookie(regVer);
    const ownerCsrf = regVer.json.csrf_token;
    const ownerPasskeyId = regVer.json.passkey.id;

    // CSRF mancante su mutazione -> 403 CSRF_INVALID
    const missingCsrf = await ctx.req('POST', '/api/protected-mutation', {
      cookie: ownerCookie,
      body: { test: 1 },
    });
    assert.equal(missingCsrf.status, 403);
    assert.equal(missingCsrf.json.error.code, 'CSRF_INVALID');

    // CSRF errato -> 403
    const badCsrf = await ctx.req('POST', '/api/protected-mutation', {
      cookie: ownerCookie,
      csrf: 'wrong-csrf-token',
      body: { test: 1 },
    });
    assert.equal(badCsrf.status, 403);

    // Origin non consentito anche con CSRF corretto -> 403
    const badOrigin = await ctx.req('POST', '/api/protected-mutation', {
      cookie: ownerCookie,
      csrf: ownerCsrf,
      origin: 'https://evil.example',
      body: { test: 1 },
    });
    assert.equal(badOrigin.status, 403);

    // CSRF + Origin validi -> 200
    const validMutation = await ctx.req('POST', '/api/protected-mutation', {
      cookie: ownerCookie,
      csrf: ownerCsrf,
      origin: 'https://musecatering.ordermaster.it',
      body: { test: 1 },
    });
    assert.equal(validMutation.status, 200);

    // Invito nuovo admin -> riceve email con codice -> verifica -> registra passkey -> accede
    const inviteRes = await ctx.req('POST', '/api/auth/admins/invite', {
      cookie: ownerCookie,
      csrf: ownerCsrf,
      body: { email: 'barbara@musecatering.it', display_name: 'Barbara' },
    });
    assert.equal(inviteRes.status, 201);
    assert.equal(ctx.sentEmails.at(-1).to, 'barbara@musecatering.it');
    assert.equal(ctx.sentEmails.at(-1).purpose, 'invite');

    const barbaraVerify = await ctx.req('POST', '/api/auth/email-code/verify', {
      body: { email: 'barbara@musecatering.it', code: ctx.sentEmails.at(-1).code },
    });
    assert.equal(barbaraVerify.status, 200);
    const barbaraSetupCookie = ctx.extractSessionCookie(barbaraVerify);
    const barbaraSetupCsrf = barbaraVerify.json.csrf_token;
    const barbaraAuth = createVirtualAuthenticator({ initialCounter: 0 });
    const bRegOpt = await ctx.req('POST', '/api/auth/passkey/register/options', {
      cookie: barbaraSetupCookie,
      csrf: barbaraSetupCsrf,
      body: {},
    });
    const bRegVer = await ctx.req('POST', '/api/auth/passkey/register/verify', {
      cookie: barbaraSetupCookie,
      csrf: barbaraSetupCsrf,
      body: {
        challenge_id: bRegOpt.json.challenge_id,
        response: barbaraAuth.makeRegistrationResponse(bRegOpt.json.options),
        device_name: 'iPhone Barbara',
      },
    });
    assert.equal(bRegVer.status, 201);
    const barbaraCookie = ctx.extractSessionCookie(bRegVer);
    const barbaraRead = await ctx.req('GET', '/api/protected-read', { cookie: barbaraCookie });
    assert.equal(barbaraRead.status, 200);
    assert.equal(barbaraRead.json.actor, 'barbara@musecatering.it');

    // Revoca passkey -> login con quella passkey viene rifiutato
    const revokePkRes = await ctx.req('DELETE', `/api/auth/passkeys/${ownerPasskeyId}`, {
      cookie: ownerCookie,
      csrf: ownerCsrf,
    });
    assert.equal(revokePkRes.status, 200);
    const pkLoginOpt = await ctx.req('POST', '/api/auth/passkey/login/options', { body: {} });
    const pkLoginRevoked = await ctx.req('POST', '/api/auth/passkey/login/verify', {
      body: {
        challenge_id: pkLoginOpt.json.challenge_id,
        response: ownerAuth.makeAuthenticationResponse(pkLoginOpt.json.options, { counterOverride: 0 }),
      },
    });
    assert.equal(pkLoginRevoked.status, 401);

    // Revoca sessione specifica di Barbara -> cookie di Barbara non più valido
    const overview = await ctx.req('GET', '/api/auth/security/overview', { cookie: ownerCookie });
    assert.equal(overview.status, 200);
    const barbaraSession = overview.json.sessions.find((s) => s.admin_email === 'barbara@musecatering.it');
    assert.ok(barbaraSession);
    const revSessRes = await ctx.req('DELETE', `/api/auth/sessions/${barbaraSession.id}`, {
      cookie: ownerCookie,
      csrf: ownerCsrf,
    });
    assert.equal(revSessRes.status, 200);
    const barbaraAfterRevoke = await ctx.req('GET', '/api/protected-read', { cookie: barbaraCookie });
    assert.equal(barbaraAfterRevoke.status, 401);

    // Scadenza sessione per idle timeout (>24 ore)
    ctx.advanceMs(24 * 3600_000 + 5000);
    const expiredIdle = await ctx.req('GET', '/api/protected-read', { cookie: ownerCookie });
    assert.equal(expiredIdle.status, 401);
    assert.equal(expiredIdle.json.error.code, 'SESSION_EXPIRED');

    // Nuovo login di Barbara con Passkey (counter 0 -> 0 consentito per passkey cloud sincronizzate)
    const bLoginOpt = await ctx.req('POST', '/api/auth/passkey/login/options', { body: {} });
    const bLoginVer = await ctx.req('POST', '/api/auth/passkey/login/verify', {
      body: {
        challenge_id: bLoginOpt.json.challenge_id,
        response: barbaraAuth.makeAuthenticationResponse(bLoginOpt.json.options, { counterOverride: 0 }),
      },
    });
    assert.equal(bLoginVer.status, 200);
    const barbaraCookie2 = ctx.extractSessionCookie(bLoginVer);
    const barbaraCsrf2 = bLoginVer.json.csrf_token;

    // Logout richiede CSRF se sessione valida e revoca la sessione server-side
    const logoutNoCsrf = await ctx.req('POST', '/api/auth/logout', { cookie: barbaraCookie2 });
    assert.equal(logoutNoCsrf.status, 403);
    const logoutOk = await ctx.req('POST', '/api/auth/logout', {
      cookie: barbaraCookie2,
      csrf: barbaraCsrf2,
    });
    assert.equal(logoutOk.status, 200);
    assert.ok(logoutOk.setCookies.some((c) => c.includes('Max-Age=0')));
    const afterLogout = await ctx.req('GET', '/api/protected-read', { cookie: barbaraCookie2 });
    assert.equal(afterLogout.status, 401);

    // Verifica scadenza assoluta (7 giorni) anche con attività periodica
    const bLoginOpt2 = await ctx.req('POST', '/api/auth/passkey/login/options', { body: {} });
    const bLoginVer2 = await ctx.req('POST', '/api/auth/passkey/login/verify', {
      body: {
        challenge_id: bLoginOpt2.json.challenge_id,
        response: barbaraAuth.makeAuthenticationResponse(bLoginOpt2.json.options, { counterOverride: 0 }),
      },
    });
    const barbaraLongCookie = ctx.extractSessionCookie(bLoginVer2);
    for (let day = 1; day <= 6; day += 1) {
      ctx.advanceMs(20 * 3600_000);
      const alive = await ctx.req('GET', '/api/protected-read', { cookie: barbaraLongCookie });
      assert.equal(alive.status, 200);
    }
    ctx.advanceMs(50 * 3600_000); // supera i 7 giorni assoluti
    const expiredAbsolute = await ctx.req('GET', '/api/protected-read', { cookie: barbaraLongCookie });
    assert.equal(expiredAbsolute.status, 401);
  } finally {
    await ctx.close();
  }
});

// ============================================================================
// TEST 5: Compatibilità /api/agent-keys e /api/bacheca/admin (cookie + CSRF e Bearer fail-closed)
// ============================================================================
test('Compatibilità /api/agent-keys e /api/bacheca/admin con sessione cookie + CSRF e Bearer fail-closed', async () => {
  const ctx = await createTestServer({ adminApiToken: 'prod-s2s-secret-xyz' });
  try {
    // 1. Senza auth -> 401
    assert.equal((await ctx.req('GET', '/api/agent-keys')).status, 401);
    assert.equal((await ctx.req('GET', '/api/bacheca/admin/participants')).status, 401);

    // 2. Bearer mock noto o errato -> 401
    assert.equal(
      (await ctx.req('GET', '/api/agent-keys', { headers: { Authorization: 'Bearer mock-jwt-token-123' } })).status,
      401
    );

    // 3. Bearer ADMIN_API_TOKEN server-to-server -> funziona invariato
    const s2sKeys = await ctx.req('GET', '/api/agent-keys', {
      headers: { Authorization: 'Bearer prod-s2s-secret-xyz' },
    });
    assert.equal(s2sKeys.status, 200);

    const s2sBacheca = await ctx.req('GET', '/api/bacheca/admin/participants', {
      headers: { Authorization: 'Bearer prod-s2s-secret-xyz' },
    });
    assert.equal(s2sBacheca.status, 200);

    // 4. Sessione cookie admin -> GET funziona, POST richiede CSRF
    const loginRes = await ctx.req('POST', '/api/auth/login', {
      body: { username: 'admin', password: 'legacy-secret-pass' },
    });
    const cookie = ctx.extractSessionCookie(loginRes);
    const csrf = loginRes.json.csrf_token;

    const cookieGetKeys = await ctx.req('GET', '/api/agent-keys', { cookie });
    assert.equal(cookieGetKeys.status, 200);

    const cookieGetBacheca = await ctx.req('GET', '/api/bacheca/admin/participants', { cookie });
    assert.equal(cookieGetBacheca.status, 200);

    // POST con cookie ma senza CSRF -> 403 CSRF_INVALID
    const noCsrfKeyCreate = await ctx.req('POST', '/api/agent-keys', {
      cookie,
      body: { name: 'Bot', scopes: ['quotes:read'] },
    });
    assert.equal(noCsrfKeyCreate.status, 403);

    // POST con cookie + CSRF valido -> 201
    const okKeyCreate = await ctx.req('POST', '/api/agent-keys', {
      cookie,
      csrf,
      body: { name: 'Bot', scopes: ['quotes:read'] },
    });
    assert.equal(okKeyCreate.status, 201);
  } finally {
    await ctx.close();
  }
});

// ============================================================================
// TEST 6: Neon scale-to-zero (0 query senza cookie), PG store parametrizzato e 42P01 503
// ============================================================================
test('Neon scale-to-zero (0 query su /session senza cookie), store PG parametrizzato e 42P01 -> 503', async () => {
  const queries = [];
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params });
      const err = new Error('relation "admin_users" does not exist');
      err.code = '42P01';
      throw err;
    },
  };

  const pgStore = createAdminAuthStore(fakePool);
  // Zero query allo startup
  assert.equal(queries.length, 0);

  const ctx = await createTestServer({ store: pgStore });
  try {
    // GET /api/auth/session senza cookie -> 200 { authenticated: false } con ZERO query al DB!
    const pubSession = await ctx.req('GET', '/api/auth/session');
    assert.equal(pubSession.status, 200);
    assert.deepEqual(pubSession.json, { authenticated: false });
    assert.equal(queries.length, 0);

    // Se lo schema manca (42P01), gli endpoint rispondono 503 controllato, mai crash
    const missingSchema = await ctx.req('POST', '/api/auth/email-code/request', {
      body: { email: 'sebastiano@musecatering.it' },
    });
    assert.equal(missingSchema.status, 503);
    assert.equal(missingSchema.json.error.code, 'ADMIN_AUTH_SCHEMA_NOT_READY');
    assert.ok(queries.length >= 1);
    assert.ok(queries[0].sql.includes('$1'));
  } finally {
    await ctx.close();
  }
});
