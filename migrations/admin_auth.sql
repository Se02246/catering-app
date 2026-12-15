-- Migrazione additiva e idempotente per il sistema di autenticazione admin Muse Catering
-- Tabelle separate con prefisso admin_*; nessun ALTER/DROP su tabelle esistenti.
-- Non richiede estensioni aggiuntive di PostgreSQL.
-- Nessun admin hardcoded: il primo admin (role = 'owner') viene inizializzato
-- automaticamente dall'ambiente ADMIN_EMAIL alla prima richiesta codice o accesso legacy.

-- 1. Amministratori autorizzati (owner iniziale da ADMIN_EMAIL + admin invitati)
CREATE TABLE IF NOT EXISTS admin_users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT,
    webauthn_user_id TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('owner', 'admin')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'disabled')),
    invited_by TEXT REFERENCES admin_users(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_login_at TIMESTAMP WITH TIME ZONE,
    disabled_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_admin_users_status
    ON admin_users (status);

-- 2. Passkey WebAuthn registrate (solo chiave pubblica COSE + metadati, mai segreti privati)
CREATE TABLE IF NOT EXISTS admin_passkeys (
    id TEXT PRIMARY KEY,
    admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    public_key TEXT NOT NULL,
    counter BIGINT NOT NULL DEFAULT 0,
    transports TEXT[] NOT NULL DEFAULT '{}',
    device_name TEXT NOT NULL,
    device_type TEXT,
    backed_up BOOLEAN NOT NULL DEFAULT FALSE,
    aaguid TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at TIMESTAMP WITH TIME ZONE,
    revoked_at TIMESTAMP WITH TIME ZONE,
    revoked_by TEXT REFERENCES admin_users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_passkeys_user_active
    ON admin_passkeys (admin_user_id, revoked_at);

-- 3. Codici email monouso a 6 cifre (solo hash HMAC/salted, TTL 10 minuti, max 5 tentativi)
CREATE TABLE IF NOT EXISTS admin_login_codes (
    id TEXT PRIMARY KEY,
    admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('login', 'recovery', 'invite')),
    code_salt TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    created_ip TEXT,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used_at TIMESTAMP WITH TIME ZONE,
    invalidated_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_admin_login_codes_user_created
    ON admin_login_codes (admin_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_login_codes_expires
    ON admin_login_codes (expires_at);

-- 4. Sessioni admin server-side (solo hash SHA-256 del cookie token a riposo)
CREATE TABLE IF NOT EXISTS admin_sessions (
    id TEXT PRIMARY KEY,
    admin_user_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    csrf_token TEXT NOT NULL,
    auth_method TEXT NOT NULL CHECK (auth_method IN ('passkey', 'email_code', 'legacy_password')),
    scope TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('full', 'passkey_setup')),
    passkey_id TEXT REFERENCES admin_passkeys(id) ON DELETE SET NULL,
    user_agent TEXT,
    ip_address TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    idle_expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    revoked_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_user_active
    ON admin_sessions (admin_user_id, revoked_at);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires
    ON admin_sessions (expires_at);

-- 5. Challenge WebAuthn monouso con scadenza breve (solo hash SHA-256 a riposo)
CREATE TABLE IF NOT EXISTS admin_webauthn_challenges (
    id TEXT PRIMARY KEY,
    challenge_hash TEXT NOT NULL UNIQUE,
    purpose TEXT NOT NULL CHECK (purpose IN ('registration', 'authentication')),
    admin_user_id TEXT REFERENCES admin_users(id) ON DELETE CASCADE,
    ip_address TEXT,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_admin_webauthn_challenges_expires
    ON admin_webauthn_challenges (expires_at);

-- 6. Audit log append-only di accessi, revoche, inviti e tentativi falliti (mai segreti nei log)
CREATE TABLE IF NOT EXISTS admin_auth_audit (
    id SERIAL PRIMARY KEY,
    admin_user_id TEXT REFERENCES admin_users(id) ON DELETE SET NULL,
    actor_email TEXT,
    event_type TEXT NOT NULL,
    success BOOLEAN NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_admin_auth_audit_created_at
    ON admin_auth_audit (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_auth_audit_user_created
    ON admin_auth_audit (admin_user_id, created_at DESC);
