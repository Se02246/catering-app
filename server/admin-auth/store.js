import { AdminAuthError, sanitizeAuditDetail } from './security.js';

function mapPgError(err) {
  if (err instanceof AdminAuthError) return err;
  if (err && err.code === '42P01') {
    return new AdminAuthError(
      503,
      'ADMIN_AUTH_SCHEMA_NOT_READY',
      'Schema autenticazione admin non inizializzato. Applicare migrations/admin_auth.sql.'
    );
  }
  return err;
}

/**
 * Store PostgreSQL per il sistema di autenticazione admin.
 * Non esegue query allo startup; usa esclusivamente query parametrizzate.
 */
export function createAdminAuthStore(pool) {
  async function query(sql, params = []) {
    try {
      return await pool.query(sql, params);
    } catch (err) {
      throw mapPgError(err);
    }
  }

  return {
    // ------------------------------------------------------------------------
    // Admin Users
    // ------------------------------------------------------------------------
    async findAdminByEmail(email) {
      const res = await query(
        `SELECT id, email, display_name, webauthn_user_id, role, status,
                invited_by, created_at, last_login_at, disabled_at
         FROM admin_users
         WHERE email = $1`,
        [email]
      );
      return res.rows[0] || null;
    },

    async findAdminById(id) {
      const res = await query(
        `SELECT id, email, display_name, webauthn_user_id, role, status,
                invited_by, created_at, last_login_at, disabled_at
         FROM admin_users
         WHERE id = $1`,
        [id]
      );
      return res.rows[0] || null;
    },

    async findAdminByWebAuthnUserId(webauthnUserId) {
      const res = await query(
        `SELECT id, email, display_name, webauthn_user_id, role, status,
                invited_by, created_at, last_login_at, disabled_at
         FROM admin_users
         WHERE webauthn_user_id = $1`,
        [webauthnUserId]
      );
      return res.rows[0] || null;
    },

    async createAdmin({ id, email, display_name = null, webauthn_user_id, role = 'admin', status = 'active', invited_by = null }) {
      const res = await query(
        `INSERT INTO admin_users (id, email, display_name, webauthn_user_id, role, status, invited_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (email) DO NOTHING
         RETURNING id, email, display_name, webauthn_user_id, role, status,
                   invited_by, created_at, last_login_at, disabled_at`,
        [id, email, display_name, webauthn_user_id, role, status, invited_by]
      );
      if (res.rows[0]) return res.rows[0];
      return this.findAdminByEmail(email);
    },

    async activateAdmin(id, nowIso) {
      const res = await query(
        `UPDATE admin_users
         SET status = 'active',
             disabled_at = NULL,
             last_login_at = COALESCE(last_login_at, $2::timestamptz)
         WHERE id = $1
         RETURNING id, email, display_name, webauthn_user_id, role, status,
                   invited_by, created_at, last_login_at, disabled_at`,
        [id, nowIso]
      );
      return res.rows[0] || null;
    },

    async touchAdminLastLogin(id, nowIso) {
      await query(
        `UPDATE admin_users
         SET last_login_at = $2::timestamptz
         WHERE id = $1`,
        [id, nowIso]
      );
    },

    async updateAdminStatus(id, status, disabledAt = null) {
      const res = await query(
        `UPDATE admin_users
         SET status = $2,
             disabled_at = $3::timestamptz
         WHERE id = $1
         RETURNING id, email, display_name, webauthn_user_id, role, status,
                   invited_by, created_at, last_login_at, disabled_at`,
        [id, status, disabledAt]
      );
      return res.rows[0] || null;
    },

    async countActiveAdmins() {
      const res = await query(
        `SELECT COUNT(*)::int AS count
         FROM admin_users
         WHERE status = 'active'`
      );
      return Number(res.rows[0]?.count || 0);
    },

    async listAdmins(nowIso) {
      const res = await query(
        `SELECT u.id, u.email, u.display_name, u.role, u.status,
                u.invited_by, u.created_at, u.last_login_at, u.disabled_at,
                (SELECT COUNT(*)::int FROM admin_passkeys p
                 WHERE p.admin_user_id = u.id AND p.revoked_at IS NULL) AS active_passkeys_count,
                (SELECT COUNT(*)::int FROM admin_sessions s
                 WHERE s.admin_user_id = u.id
                   AND s.revoked_at IS NULL
                   AND s.expires_at > $1::timestamptz
                   AND s.idle_expires_at > $1::timestamptz) AS active_sessions_count
         FROM admin_users u
         ORDER BY CASE WHEN u.role = 'owner' THEN 0 ELSE 1 END, u.created_at ASC`,
        [nowIso]
      );
      return res.rows;
    },

    // ------------------------------------------------------------------------
    // Passkeys
    // ------------------------------------------------------------------------
    async countActivePasskeys() {
      const res = await query(
        `SELECT COUNT(*)::int AS count
         FROM admin_passkeys p
         INNER JOIN admin_users u ON u.id = p.admin_user_id
         WHERE p.revoked_at IS NULL
           AND u.status <> 'disabled'`
      );
      return Number(res.rows[0]?.count || 0);
    },

    async listPasskeys({ adminUserId = null, includeRevoked = false } = {}) {
      const conditions = [];
      const params = [];
      if (adminUserId) {
        params.push(adminUserId);
        conditions.push(`p.admin_user_id = $${params.length}`);
      }
      if (!includeRevoked) {
        conditions.push('p.revoked_at IS NULL');
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const res = await query(
        `SELECT p.id, p.admin_user_id, u.email AS admin_email, u.display_name AS admin_display_name,
                p.credential_id, p.counter, p.transports, p.device_name,
                p.device_type, p.backed_up, p.aaguid,
                p.created_at, p.last_used_at, p.revoked_at
         FROM admin_passkeys p
         INNER JOIN admin_users u ON u.id = p.admin_user_id
         ${whereClause}
         ORDER BY p.revoked_at IS NOT NULL, p.created_at DESC`,
        params
      );
      return res.rows.map((r) => ({ ...r, counter: Number(r.counter || 0) }));
    },

    async findActivePasskeyByCredentialId(credentialId) {
      const res = await query(
        `SELECT p.id, p.admin_user_id, p.credential_id, p.public_key, p.counter,
                p.transports, p.device_name, p.device_type, p.backed_up, p.aaguid,
                p.created_at, p.last_used_at, p.revoked_at
         FROM admin_passkeys p
         WHERE p.credential_id = $1
           AND p.revoked_at IS NULL`,
        [credentialId]
      );
      const row = res.rows[0];
      if (!row) return null;
      return { ...row, counter: Number(row.counter || 0) };
    },

    async findPasskeyById(id) {
      const res = await query(
        `SELECT id, admin_user_id, credential_id, counter, transports,
                device_name, device_type, backed_up, aaguid,
                created_at, last_used_at, revoked_at
         FROM admin_passkeys
         WHERE id = $1`,
        [id]
      );
      const row = res.rows[0];
      if (!row) return null;
      return { ...row, counter: Number(row.counter || 0) };
    },

    async createPasskey({
      id,
      admin_user_id,
      credential_id,
      public_key,
      counter = 0,
      transports = [],
      device_name,
      device_type = null,
      backed_up = false,
      aaguid = null,
    }) {
      const res = await query(
        `INSERT INTO admin_passkeys (
            id, admin_user_id, credential_id, public_key, counter,
            transports, device_name, device_type, backed_up, aaguid
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, admin_user_id, credential_id, counter, transports,
                   device_name, device_type, backed_up, aaguid,
                   created_at, last_used_at, revoked_at`,
        [
          id,
          admin_user_id,
          credential_id,
          public_key,
          Number(counter || 0),
          Array.isArray(transports) ? transports : [],
          device_name,
          device_type,
          Boolean(backed_up),
          aaguid,
        ]
      );
      const row = res.rows[0];
      return { ...row, counter: Number(row.counter || 0) };
    },

    async updatePasskeyCounterAndLastUsed(id, newCounter, nowIso) {
      await query(
        `UPDATE admin_passkeys
         SET counter = $2,
             last_used_at = $3::timestamptz
         WHERE id = $1`,
        [id, Number(newCounter || 0), nowIso]
      );
    },

    async revokePasskey(id, revokedBy, nowIso) {
      const res = await query(
        `UPDATE admin_passkeys
         SET revoked_at = $3::timestamptz,
             revoked_by = $2
         WHERE id = $1 AND revoked_at IS NULL
         RETURNING id, admin_user_id, device_name, revoked_at`,
        [id, revokedBy, nowIso]
      );
      return res.rows[0] || null;
    },

    async revokeAllPasskeysForUser(adminUserId, revokedBy, nowIso) {
      const res = await query(
        `UPDATE admin_passkeys
         SET revoked_at = $3::timestamptz,
             revoked_by = $2
         WHERE admin_user_id = $1 AND revoked_at IS NULL
         RETURNING id`,
        [adminUserId, revokedBy, nowIso]
      );
      return res.rows.length;
    },

    // ------------------------------------------------------------------------
    // Email Login Codes (hash-only)
    // ------------------------------------------------------------------------
    async invalidateActiveLoginCodesForUser(adminUserId, nowIso) {
      await query(
        `UPDATE admin_login_codes
         SET invalidated_at = $2::timestamptz
         WHERE admin_user_id = $1
           AND used_at IS NULL
           AND invalidated_at IS NULL`,
        [adminUserId, nowIso]
      );
    },

    async createLoginCode({
      id,
      admin_user_id,
      purpose,
      code_salt,
      code_hash,
      max_attempts = 5,
      created_ip = null,
      expires_at,
    }) {
      const res = await query(
        `INSERT INTO admin_login_codes (
            id, admin_user_id, purpose, code_salt, code_hash,
            max_attempts, created_ip, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
         RETURNING id, admin_user_id, purpose, attempts, max_attempts, expires_at, created_at`,
        [id, admin_user_id, purpose, code_salt, code_hash, max_attempts, created_ip, expires_at]
      );
      return res.rows[0];
    },

    async findLatestActiveLoginCodeForUser(adminUserId, nowIso) {
      const res = await query(
        `SELECT id, admin_user_id, purpose, code_salt, code_hash,
                attempts, max_attempts, expires_at, used_at, invalidated_at, created_at
         FROM admin_login_codes
         WHERE admin_user_id = $1
           AND used_at IS NULL
           AND invalidated_at IS NULL
           AND expires_at > $2::timestamptz
         ORDER BY created_at DESC
         LIMIT 1`,
        [adminUserId, nowIso]
      );
      return res.rows[0] || null;
    },

    async incrementLoginCodeAttempt(id, nowIso) {
      const res = await query(
        `UPDATE admin_login_codes
         SET attempts = attempts + 1,
             invalidated_at = CASE
               WHEN attempts + 1 >= max_attempts THEN $2::timestamptz
               ELSE invalidated_at
             END
         WHERE id = $1
           AND used_at IS NULL
           AND invalidated_at IS NULL
         RETURNING id, attempts, max_attempts, invalidated_at`,
        [id, nowIso]
      );
      return res.rows[0] || null;
    },

    async markLoginCodeUsed(id, nowIso) {
      const res = await query(
        `UPDATE admin_login_codes
         SET used_at = $2::timestamptz
         WHERE id = $1
           AND used_at IS NULL
           AND invalidated_at IS NULL
           AND expires_at > $2::timestamptz
         RETURNING id, admin_user_id, purpose, used_at`,
        [id, nowIso]
      );
      return res.rows[0] || null;
    },

    // ------------------------------------------------------------------------
    // Sessions (hash-only)
    // ------------------------------------------------------------------------
    async createSession({
      id,
      admin_user_id,
      token_hash,
      csrf_token,
      auth_method,
      scope = 'full',
      passkey_id = null,
      user_agent = null,
      ip_address = null,
      idle_expires_at,
      expires_at,
    }) {
      const res = await query(
        `INSERT INTO admin_sessions (
            id, admin_user_id, token_hash, csrf_token, auth_method, scope,
            passkey_id, user_agent, ip_address, idle_expires_at, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11::timestamptz)
         RETURNING id, admin_user_id, csrf_token, auth_method, scope, passkey_id,
                   user_agent, ip_address, created_at, last_seen_at, idle_expires_at, expires_at`,
        [
          id,
          admin_user_id,
          token_hash,
          csrf_token,
          auth_method,
          scope,
          passkey_id,
          user_agent,
          ip_address,
          idle_expires_at,
          expires_at,
        ]
      );
      return res.rows[0];
    },

    async findActiveSessionByTokenHash(tokenHash, nowIso) {
      const res = await query(
        `SELECT s.id, s.admin_user_id, s.csrf_token, s.auth_method, s.scope,
                s.passkey_id, s.user_agent, s.ip_address,
                s.created_at, s.last_seen_at, s.idle_expires_at, s.expires_at,
                u.email AS user_email, u.display_name AS user_display_name,
                u.role AS user_role, u.status AS user_status,
                u.webauthn_user_id AS user_webauthn_user_id
         FROM admin_sessions s
         INNER JOIN admin_users u ON u.id = s.admin_user_id
         WHERE s.token_hash = $1
           AND s.revoked_at IS NULL
           AND s.expires_at > $2::timestamptz
           AND s.idle_expires_at > $2::timestamptz
           AND u.status <> 'disabled'`,
        [tokenHash, nowIso]
      );
      return res.rows[0] || null;
    },

    async touchSession(id, nowIso, newIdleExpiresAt) {
      await query(
        `UPDATE admin_sessions
         SET last_seen_at = $2::timestamptz,
             idle_expires_at = LEAST(expires_at, $3::timestamptz)
         WHERE id = $1 AND revoked_at IS NULL`,
        [id, nowIso, newIdleExpiresAt]
      );
    },

    async revokeSession(id, nowIso) {
      const res = await query(
        `UPDATE admin_sessions
         SET revoked_at = $2::timestamptz
         WHERE id = $1 AND revoked_at IS NULL
         RETURNING id, admin_user_id, revoked_at`,
        [id, nowIso]
      );
      return res.rows[0] || null;
    },

    async revokeSessionByTokenHash(tokenHash, nowIso) {
      const res = await query(
        `UPDATE admin_sessions
         SET revoked_at = $2::timestamptz
         WHERE token_hash = $1 AND revoked_at IS NULL
         RETURNING id, admin_user_id, revoked_at`,
        [tokenHash, nowIso]
      );
      return res.rows[0] || null;
    },

    async revokeAllSessionsForUser(adminUserId, nowIso, { exceptSessionId = null } = {}) {
      if (exceptSessionId) {
        const res = await query(
          `UPDATE admin_sessions
           SET revoked_at = $2::timestamptz
           WHERE admin_user_id = $1 AND revoked_at IS NULL AND id <> $3
           RETURNING id`,
          [adminUserId, nowIso, exceptSessionId]
        );
        return res.rows.length;
      }
      const res = await query(
        `UPDATE admin_sessions
         SET revoked_at = $2::timestamptz
         WHERE admin_user_id = $1 AND revoked_at IS NULL
         RETURNING id`,
        [adminUserId, nowIso]
      );
      return res.rows.length;
    },

    async revokeAllSessions(nowIso, { exceptSessionId = null } = {}) {
      if (exceptSessionId) {
        const res = await query(
          `UPDATE admin_sessions
           SET revoked_at = $1::timestamptz
           WHERE revoked_at IS NULL AND id <> $2
           RETURNING id`,
          [nowIso, exceptSessionId]
        );
        return res.rows.length;
      }
      const res = await query(
        `UPDATE admin_sessions
         SET revoked_at = $1::timestamptz
         WHERE revoked_at IS NULL
         RETURNING id`,
        [nowIso]
      );
      return res.rows.length;
    },

    async listActiveSessions(nowIso, { adminUserId = null } = {}) {
      const params = [nowIso];
      let filterSql = '';
      if (adminUserId) {
        params.push(adminUserId);
        filterSql = `AND s.admin_user_id = $${params.length}`;
      }
      const res = await query(
        `SELECT s.id, s.admin_user_id, u.email AS admin_email,
                s.auth_method, s.scope, s.passkey_id,
                s.user_agent, s.ip_address,
                s.created_at, s.last_seen_at, s.idle_expires_at, s.expires_at
         FROM admin_sessions s
         INNER JOIN admin_users u ON u.id = s.admin_user_id
         WHERE s.revoked_at IS NULL
           AND s.expires_at > $1::timestamptz
           AND s.idle_expires_at > $1::timestamptz
           ${filterSql}
         ORDER BY s.last_seen_at DESC`,
        params
      );
      return res.rows;
    },

    // ------------------------------------------------------------------------
    // WebAuthn Challenges (hash-only, one-time)
    // ------------------------------------------------------------------------
    async createChallenge({ id, challenge_hash, purpose, admin_user_id = null, ip_address = null, expires_at }) {
      const res = await query(
        `INSERT INTO admin_webauthn_challenges (
            id, challenge_hash, purpose, admin_user_id, ip_address, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
         RETURNING id, purpose, admin_user_id, expires_at, created_at`,
        [id, challenge_hash, purpose, admin_user_id, ip_address, expires_at]
      );
      return res.rows[0];
    },

    async consumeChallenge({ id, purpose, admin_user_id = null, nowIso }) {
      const params = [id, purpose, nowIso];
      let userCheck = '';
      if (admin_user_id !== null && admin_user_id !== undefined) {
        params.push(admin_user_id);
        userCheck = `AND admin_user_id = $${params.length}`;
      }
      const res = await query(
        `UPDATE admin_webauthn_challenges
         SET used_at = $3::timestamptz
         WHERE id = $1
           AND purpose = $2
           AND used_at IS NULL
           AND expires_at > $3::timestamptz
           ${userCheck}
         RETURNING id, challenge_hash, purpose, admin_user_id, ip_address, expires_at`,
        params
      );
      return res.rows[0] || null;
    },

    // ------------------------------------------------------------------------
    // Audit Log (mai segreti nei log)
    // ------------------------------------------------------------------------
    async writeAuditLog({
      admin_user_id = null,
      actor_email = null,
      event_type,
      success,
      ip_address = null,
      user_agent = null,
      detail = {},
    }) {
      const safeDetail = sanitizeAuditDetail(detail || {});
      try {
        await query(
          `INSERT INTO admin_auth_audit (
              admin_user_id, actor_email, event_type, success, ip_address, user_agent, detail
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
          [
            admin_user_id,
            actor_email,
            event_type,
            Boolean(success),
            ip_address,
            user_agent ? String(user_agent).slice(0, 256) : null,
            JSON.stringify(safeDetail),
          ]
        );
      } catch (err) {
        // Non blocca l'operazione principale se l'audit log fallisce, ma segnala senza segreti
        if (err instanceof AdminAuthError) throw err;
        console.error('[AdminAuth Audit Error]', err?.message || 'audit write failed');
      }
    },

    async listAuditLogs({ limit = 50 } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const res = await query(
        `SELECT id, admin_user_id, actor_email, event_type, success,
                ip_address, user_agent, detail, created_at
         FROM admin_auth_audit
         ORDER BY id DESC
         LIMIT $1`,
        [safeLimit]
      );
      return res.rows;
    },

    // ------------------------------------------------------------------------
    // Legacy password transition table (read-only lookup)
    // ------------------------------------------------------------------------
    async findLegacyUserByUsername(username) {
      const res = await query(
        `SELECT id, username, password_hash FROM users WHERE username = $1`,
        [username]
      );
      return res.rows[0] || null;
    },
  };
}
