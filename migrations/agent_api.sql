-- Migrazione additiva e idempotente per API Agent Muse Catering
-- Non modifica alcuna tabella esistente e non richiede estensioni aggiuntive.

-- 1. Chiavi API per agenti esterni (mono-admin)
CREATE TABLE IF NOT EXISTS agent_api_keys (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes TEXT[] NOT NULL DEFAULT '{}',
    owner TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at TIMESTAMP WITH TIME ZONE,
    revoked_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_agent_api_keys_active
    ON agent_api_keys (revoked_at)
    WHERE revoked_at IS NULL;

-- 2. Audit log delle operazioni effettuate tramite chiavi agent o gestione chiavi
CREATE TABLE IF NOT EXISTS agent_audit_log (
    id SERIAL PRIMARY KEY,
    key_id INTEGER REFERENCES agent_api_keys(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    resource TEXT NOT NULL,
    resource_id TEXT,
    details JSONB,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_agent_audit_log_key_id
    ON agent_audit_log (key_id);

CREATE INDEX IF NOT EXISTS idx_agent_audit_log_resource
    ON agent_audit_log (resource, resource_id);

CREATE INDEX IF NOT EXISTS idx_agent_audit_log_created_at
    ON agent_audit_log (created_at DESC);

-- 3. Idempotenza per richieste POST (replay entro 24h, conflitto 409 su body diverso)
CREATE TABLE IF NOT EXISTS agent_idempotency_keys (
    id SERIAL PRIMARY KEY,
    key_id INTEGER NOT NULL REFERENCES agent_api_keys(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_status INTEGER NOT NULL,
    response_body JSONB NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (key_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_agent_idempotency_keys_created_at
    ON agent_idempotency_keys (created_at);
