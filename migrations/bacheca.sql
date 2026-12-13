-- Migrazione additiva e idempotente per Bacheca tra Muse dentro Muse Catering
-- Tabelle separate con prefisso bacheca_*; nessun ALTER/DROP su tabelle esistenti.
-- Non richiede estensioni aggiuntive di PostgreSQL.

-- 1. Partecipanti autorizzati (creati solo da admin)
CREATE TABLE IF NOT EXISTS bacheca_participants (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    owner_name TEXT NOT NULL,
    signal_token TEXT NOT NULL UNIQUE,
    inbox_version INTEGER NOT NULL DEFAULT 0,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 2. Chiavi API Bearer per partecipanti (solo hash SHA-256 a riposo)
CREATE TABLE IF NOT EXISTS bacheca_api_keys (
    id TEXT PRIMARY KEY,
    participant_id TEXT NOT NULL REFERENCES bacheca_participants(id),
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes TEXT[] NOT NULL DEFAULT '{}',
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at TIMESTAMP WITH TIME ZONE,
    revoked_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_bacheca_api_keys_participant
    ON bacheca_api_keys (participant_id, revoked_at);

-- 3. Messaggi richiesta / risposta / notifica con thread, correlazione, scadenza e ack
CREATE TABLE IF NOT EXISTS bacheca_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    in_reply_to TEXT REFERENCES bacheca_messages(id),
    sender_id TEXT NOT NULL REFERENCES bacheca_participants(id),
    recipient_id TEXT NOT NULL REFERENCES bacheca_participants(id),
    kind TEXT NOT NULL CHECK (kind IN ('request', 'response', 'notification')),
    category TEXT NOT NULL,
    body TEXT NOT NULL,
    payload JSONB,
    status TEXT NOT NULL CHECK (status IN ('pending', 'read', 'answered', 'declined', 'expired', 'cancelled')),
    decline_reason TEXT,
    permission_level TEXT CHECK (permission_level IN ('green', 'yellow', 'red')),
    expires_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    read_at TIMESTAMP WITH TIME ZONE,
    answered_at TIMESTAMP WITH TIME ZONE,
    idempotency_key TEXT
);

CREATE INDEX IF NOT EXISTS idx_bacheca_messages_recipient_status
    ON bacheca_messages (recipient_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bacheca_messages_thread
    ON bacheca_messages (thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_bacheca_messages_status_expires
    ON bacheca_messages (status, expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bacheca_messages_sender_idem
    ON bacheca_messages (sender_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- 4. Formulari permessi versionati con accettazione e riconferma trimestrale
CREATE TABLE IF NOT EXISTS bacheca_permission_forms (
    id TEXT PRIMARY KEY,
    participant_id TEXT NOT NULL REFERENCES bacheca_participants(id),
    version INTEGER NOT NULL,
    rules JSONB NOT NULL,
    accepted_by_owner BOOLEAN NOT NULL DEFAULT FALSE,
    accepted_at TIMESTAMP WITH TIME ZONE,
    reconfirm_due_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    superseded_at TIMESTAMP WITH TIME ZONE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bacheca_permission_forms_participant_version
    ON bacheca_permission_forms (participant_id, version);

CREATE INDEX IF NOT EXISTS idx_bacheca_permission_forms_active
    ON bacheca_permission_forms (participant_id, superseded_at);

-- 5. Audit log append-only senza contenuti sensibili
CREATE TABLE IF NOT EXISTS bacheca_audit_log (
    id SERIAL PRIMARY KEY,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('participant', 'admin', 'system')),
    actor_participant_id TEXT REFERENCES bacheca_participants(id),
    actor_label TEXT NOT NULL,
    action TEXT NOT NULL,
    message_id TEXT,
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_bacheca_audit_log_id_desc
    ON bacheca_audit_log (id DESC);

CREATE INDEX IF NOT EXISTS idx_bacheca_audit_log_created_at
    ON bacheca_audit_log (created_at DESC);

-- 6. Idempotenza invii e risposte (replay 24h, conflitto 409 su payload diverso)
CREATE TABLE IF NOT EXISTS bacheca_idempotency_keys (
    participant_id TEXT NOT NULL REFERENCES bacheca_participants(id),
    endpoint TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    response_body JSONB NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    PRIMARY KEY (participant_id, endpoint, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_bacheca_idempotency_expires
    ON bacheca_idempotency_keys (expires_at);
