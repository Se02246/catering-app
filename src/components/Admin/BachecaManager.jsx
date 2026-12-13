import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
    MessageSquare,
    Users,
    KeyRound,
    Plus,
    Copy,
    Check,
    Trash2,
    RefreshCw,
    AlertTriangle,
    ShieldCheck,
    Loader2,
    X,
    Power,
    Radio,
    History,
} from 'lucide-react';
import { api } from '../../services/api';
import { formatDateTimeItalian } from '../../utils/dateFormatting';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const BACHECA_SCOPES = [
    { scope: 'messages:read', label: 'Lettura messaggi' },
    { scope: 'messages:send', label: 'Invio messaggi' },
    { scope: 'messages:reply', label: 'Risposta messaggi' },
    { scope: 'permissions:read', label: 'Lettura permessi' },
    { scope: 'permissions:write', label: 'Modifica permessi' },
    { scope: 'admin', label: 'Amministrazione' },
];

const DEFAULT_MUSE_SCOPES = [
    'messages:send',
    'messages:read',
    'messages:reply',
    'permissions:read',
    'permissions:write',
];

const READ_ONLY_SCOPES = ['messages:read', 'permissions:read'];

const SCOPE_LABELS = Object.fromEntries(
    BACHECA_SCOPES.map((item) => [item.scope, item.label])
);

const ACTOR_TYPE_STYLES = {
    admin: {
        label: 'Admin',
        bg: 'rgba(155, 57, 61, 0.12)',
        color: 'var(--color-primary-dark)',
    },
    participant: {
        label: 'Partecipante',
        bg: '#DBEAFE',
        color: '#1E40AF',
    },
    system: {
        label: 'Sistema',
        bg: '#F3F4F6',
        color: '#374151',
    },
};

const AUDIT_ACTION_LABELS = {
    participant_create: 'Creazione partecipante',
    participant_toggle: 'Stato partecipante',
    key_create: 'Creazione chiave API',
    key_revoke: 'Revoca chiave API',
    form_update: 'Aggiornamento permessi',
    send: 'Invio messaggio',
    read: 'Lettura',
    ack: 'Presa visione',
    reply: 'Risposta',
    cancel: 'Annullamento',
    expire: 'Scadenza automatica',
    permission_decision: 'Decisione permesso',
};

function toSlug(value) {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
}

function formatAuditDetail(entry) {
    const parts = [];
    const detail = entry?.detail && typeof entry.detail === 'object' ? entry.detail : {};

    if (detail.participant_id) parts.push(`Partecipante: ${detail.participant_id}`);
    if (detail.display_name) parts.push(`Nome: ${detail.display_name}`);
    if (detail.owner_name) parts.push(`Referente: ${detail.owner_name}`);
    if (typeof detail.active === 'boolean') parts.push(detail.active ? 'Attivato' : 'Disattivato');
    if (detail.key_name) {
        const prefix = detail.key_prefix ? ` (${detail.key_prefix}...)` : '';
        parts.push(`Chiave: ${detail.key_name}${prefix}`);
    }
    if (detail.sender_id) parts.push(`Da: ${detail.sender_id}`);
    if (detail.recipient_id) parts.push(`A: ${detail.recipient_id}`);
    if (detail.kind) parts.push(`Tipo: ${detail.kind}`);
    if (detail.category) parts.push(`Categoria: ${detail.category}`);
    if (detail.endpoint) parts.push(`Endpoint: ${detail.endpoint}`);
    if (detail.count !== undefined) parts.push(`Elementi: ${detail.count}`);
    if (detail.decision) parts.push(`Esito: ${detail.decision}`);
    if (detail.version !== undefined) parts.push(`Versione: v${detail.version}`);
    if (entry?.message_id) parts.push(`Messaggio: ${String(entry.message_id).slice(0, 8)}…`);

    if (parts.length > 0) {
        return parts.join(' • ');
    }

    const fallbackKeys = Object.keys(detail);
    if (fallbackKeys.length === 0) return '—';
    return fallbackKeys
        .slice(0, 4)
        .map((k) => `${k}: ${String(detail[k])}`)
        .join(' • ');
}

const BachecaManager = () => {
    const [participants, setParticipants] = useState([]);
    const [keys, setKeys] = useState([]);
    const [maxKeysPerParticipant, setMaxKeysPerParticipant] = useState(4);
    const [auditEntries, setAuditEntries] = useState([]);
    const [auditLimit, setAuditLimit] = useState(50);

    const [loading, setLoading] = useState(true);
    const [auditLoading, setAuditLoading] = useState(false);
    const [creatingParticipant, setCreatingParticipant] = useState(false);
    const [togglingId, setTogglingId] = useState(null);
    const [creatingKey, setCreatingKey] = useState(false);
    const [revokingId, setRevokingId] = useState(null);
    const [keyToRevoke, setKeyToRevoke] = useState(null);

    // Form creazione partecipante
    const [displayName, setDisplayName] = useState('');
    const [slug, setSlug] = useState('');
    const [ownerName, setOwnerName] = useState('');
    const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);

    // Form generazione chiave
    const [selectedParticipantId, setSelectedParticipantId] = useState('');
    const [keyName, setKeyName] = useState('');
    const [selectedScopes, setSelectedScopes] = useState([...DEFAULT_MUSE_SCOPES]);
    const [keysFilterParticipant, setKeysFilterParticipant] = useState('all');

    // Banner one-time chiave e feedback
    const [newKeyBanner, setNewKeyBanner] = useState(null);
    const [copiedItemKey, setCopiedItemKey] = useState(null);
    const [message, setMessage] = useState(null);

    const copyTimeoutRef = useRef(null);
    const bannerRef = useRef(null);
    const keyFormRef = useRef(null);

    const applyLoadedData = (participantsRes, keysRes, auditRes) => {
        const loadedParticipants = participantsRes?.data || [];
        setParticipants(loadedParticipants);
        setKeys(keysRes?.data || []);
        setMaxKeysPerParticipant(keysRes?.max_active_keys_per_participant ?? 4);
        setAuditEntries(auditRes?.data || []);
        setSelectedParticipantId((prev) => {
            if (prev && loadedParticipants.some((p) => p.id === prev)) {
                return prev;
            }
            return loadedParticipants[0]?.id || '';
        });
    };

    const loadAll = async (limitOverride = auditLimit) => {
        setLoading(true);
        try {
            const [participantsRes, keysRes, auditRes] = await Promise.all([
                api.getBachecaParticipants(),
                api.getBachecaKeys(),
                api.getBachecaAudit(limitOverride),
            ]);
            applyLoadedData(participantsRes, keysRes, auditRes);
        } catch (err) {
            console.error('Errore caricamento Bacheca:', err);
            setMessage({ type: 'error', text: err.message || 'Errore nel caricamento dei dati Bacheca' });
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        let cancelled = false;
        Promise.all([
            api.getBachecaParticipants(),
            api.getBachecaKeys(),
            api.getBachecaAudit(50),
        ])
            .then(([participantsRes, keysRes, auditRes]) => {
                if (cancelled) return;
                applyLoadedData(participantsRes, keysRes, auditRes);
            })
            .catch((err) => {
                if (cancelled) return;
                console.error('Errore caricamento Bacheca:', err);
                setMessage({ type: 'error', text: err.message || 'Errore nel caricamento dei dati Bacheca' });
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });

        return () => {
            cancelled = true;
            if (copyTimeoutRef.current) {
                clearTimeout(copyTimeoutRef.current);
            }
        };
    }, []);

    const keysByParticipant = useMemo(() => {
        const grouped = new Map();
        for (const p of participants) {
            grouped.set(p.id, []);
        }
        for (const k of keys) {
            if (!grouped.has(k.participant_id)) {
                grouped.set(k.participant_id, []);
            }
            grouped.get(k.participant_id).push(k);
        }
        return grouped;
    }, [participants, keys]);

    const activeCountByParticipant = useMemo(() => {
        const counts = new Map();
        for (const k of keys) {
            if (!k.revoked_at) {
                counts.set(k.participant_id, (counts.get(k.participant_id) || 0) + 1);
            }
        }
        return counts;
    }, [keys]);

    const activeParticipantsCount = useMemo(
        () => participants.filter((p) => p.active).length,
        [participants]
    );

    const activeKeysTotal = useMemo(
        () => keys.filter((k) => !k.revoked_at).length,
        [keys]
    );

    const selectedParticipantActiveKeys = selectedParticipantId
        ? activeCountByParticipant.get(selectedParticipantId) || 0
        : 0;
    const selectedParticipantLimitReached =
        Boolean(selectedParticipantId) && selectedParticipantActiveKeys >= maxKeysPerParticipant;

    const handleCopyText = async (text, itemKey) => {
        if (!text) return;
        try {
            await navigator.clipboard.writeText(text);
            setCopiedItemKey(itemKey);
            if (copyTimeoutRef.current) {
                clearTimeout(copyTimeoutRef.current);
            }
            copyTimeoutRef.current = setTimeout(() => setCopiedItemKey(null), 2500);
        } catch (err) {
            console.error('Errore copia negli appunti:', err);
            setMessage({
                type: 'error',
                text: 'Impossibile copiare automaticamente. Seleziona e copia manualmente il valore.',
            });
        }
    };

    const handleDisplayNameChange = (value) => {
        setDisplayName(value);
        if (!slugManuallyEdited) {
            setSlug(toSlug(value));
        }
    };

    const handleSlugChange = (value) => {
        setSlugManuallyEdited(true);
        setSlug(value.toLowerCase());
    };

    const handleCreateParticipant = async (e) => {
        e.preventDefault();
        setMessage(null);

        const trimmedDisplayName = displayName.trim();
        const trimmedSlug = slug.trim();
        const trimmedOwnerName = ownerName.trim();

        if (!trimmedDisplayName) {
            setMessage({ type: 'error', text: 'Inserisci il nome del partecipante.' });
            return;
        }
        if (!SLUG_RE.test(trimmedSlug)) {
            setMessage({
                type: 'error',
                text: 'Lo slug deve contenere solo lettere minuscole, numeri e trattini (max 40 caratteri, senza iniziare con un trattino).',
            });
            return;
        }
        if (!trimmedOwnerName) {
            setMessage({ type: 'error', text: 'Inserisci il nome del titolare o referente del partecipante.' });
            return;
        }

        setCreatingParticipant(true);
        try {
            const res = await api.createBachecaParticipant({
                id: trimmedSlug,
                display_name: trimmedDisplayName,
                owner_name: trimmedOwnerName,
            });
            const created = res.participant;
            setDisplayName('');
            setSlug('');
            setOwnerName('');
            setSlugManuallyEdited(false);
            if (created?.id) {
                setSelectedParticipantId(created.id);
            }
            setMessage({
                type: 'success',
                text: `Partecipante "${created?.display_name || trimmedDisplayName}" (${created?.id || trimmedSlug}) creato con successo.`,
            });
            await loadAll();
        } catch (err) {
            console.error('Errore creazione partecipante:', err);
            setMessage({ type: 'error', text: err.message || 'Errore durante la creazione del partecipante' });
        } finally {
            setCreatingParticipant(false);
        }
    };

    const handleToggleParticipant = async (participant) => {
        setMessage(null);
        setTogglingId(participant.id);
        try {
            const nextActive = !participant.active;
            await api.toggleBachecaParticipant(participant.id, nextActive);
            setMessage({
                type: 'success',
                text: `Partecipante "${participant.display_name}" ${nextActive ? 'attivato' : 'disattivato'}.`,
            });
            await loadAll();
        } catch (err) {
            console.error('Errore toggle partecipante:', err);
            setMessage({ type: 'error', text: err.message || 'Errore durante il cambio di stato del partecipante' });
        } finally {
            setTogglingId(null);
        }
    };

    const toggleScope = (scope) => {
        setSelectedScopes((prev) =>
            prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
        );
    };

    const handleCreateKey = async (e) => {
        e.preventDefault();
        setMessage(null);

        if (!selectedParticipantId) {
            setMessage({ type: 'error', text: 'Seleziona un partecipante prima di generare una chiave.' });
            return;
        }
        const trimmedName = keyName.trim();
        if (!trimmedName) {
            setMessage({ type: 'error', text: 'Inserisci un nome identificativo per la chiave API.' });
            return;
        }
        if (selectedScopes.length === 0) {
            setMessage({ type: 'error', text: 'Seleziona almeno un permesso per la chiave API.' });
            return;
        }

        setCreatingKey(true);
        try {
            const data = await api.createBachecaKey(selectedParticipantId, {
                name: trimmedName,
                scopes: selectedScopes,
            });
            const targetParticipant = participants.find((p) => p.id === selectedParticipantId);
            setNewKeyBanner({
                rawKey: data.api_key,
                keyName: data.key?.name || trimmedName,
                participantId: selectedParticipantId,
                participantName: targetParticipant?.display_name || selectedParticipantId,
            });
            setCopiedItemKey(null);
            setKeyName('');
            setMessage({
                type: 'success',
                text: `Chiave "${data.key?.name || trimmedName}" generata per ${targetParticipant?.display_name || selectedParticipantId}.`,
            });
            await loadAll();
            setTimeout(() => {
                bannerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }, 50);
        } catch (err) {
            console.error('Errore generazione chiave Bacheca:', err);
            setMessage({ type: 'error', text: err.message || 'Errore durante la generazione della chiave API' });
        } finally {
            setCreatingKey(false);
        }
    };

    const confirmRevoke = async () => {
        if (!keyToRevoke) return;
        const target = keyToRevoke;
        setKeyToRevoke(null);
        setRevokingId(target.id);
        setMessage(null);
        try {
            await api.revokeBachecaKey(target.id);
            setMessage({
                type: 'success',
                text: `Chiave "${target.name}" (${target.participant_id}) revocata con successo.`,
            });
            await loadAll();
        } catch (err) {
            console.error('Errore revoca chiave Bacheca:', err);
            setMessage({ type: 'error', text: err.message || 'Errore durante la revoca della chiave API' });
        } finally {
            setRevokingId(null);
        }
    };

    const handleAuditLimitChange = async (nextLimit) => {
        setAuditLimit(nextLimit);
        setAuditLoading(true);
        try {
            const auditRes = await api.getBachecaAudit(nextLimit);
            setAuditEntries(auditRes?.data || []);
        } catch (err) {
            console.error('Errore caricamento audit Bacheca:', err);
            setMessage({ type: 'error', text: err.message || 'Errore nel caricamento del registro audit' });
        } finally {
            setAuditLoading(false);
        }
    };

    const scrollToKeyFormFor = (participantId) => {
        setSelectedParticipantId(participantId);
        keyFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    const visibleParticipantsForKeys = useMemo(() => {
        if (keysFilterParticipant === 'all') {
            return participants;
        }
        return participants.filter((p) => p.id === keysFilterParticipant);
    }, [participants, keysFilterParticipant]);

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.75rem' }}>
            {/* Header riepilogativo */}
            <div style={{
                backgroundColor: 'white',
                borderRadius: '16px',
                padding: '1.5rem',
                boxShadow: 'var(--shadow-sm)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '1rem',
            }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.9rem' }}>
                    <div style={{
                        width: '44px',
                        height: '44px',
                        borderRadius: '12px',
                        backgroundColor: 'rgba(155, 57, 61, 0.1)',
                        color: 'var(--color-primary)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                    }}>
                        <MessageSquare size={22} />
                    </div>
                    <div>
                        <h2 style={{ margin: 0, fontSize: '1.35rem', color: 'var(--color-primary-dark)' }}>
                            Bacheca tra Muse
                        </h2>
                        <p style={{ margin: '0.2rem 0 0 0', fontSize: '0.9rem', color: 'var(--color-text-muted)' }}>
                            Gestisci partecipanti, URL segnale sentinella, chiavi API e registro audit di <code>/api/bacheca</code>.
                        </p>
                    </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <span style={{
                        padding: '0.45rem 0.9rem',
                        borderRadius: '999px',
                        fontSize: '0.85rem',
                        fontWeight: '700',
                        backgroundColor: 'rgba(155, 57, 61, 0.08)',
                        color: 'var(--color-primary-dark)',
                    }}>
                        {activeParticipantsCount} / {participants.length} partecipanti attivi
                    </span>
                    <span style={{
                        padding: '0.45rem 0.9rem',
                        borderRadius: '999px',
                        fontSize: '0.85rem',
                        fontWeight: '700',
                        backgroundColor: '#F3F4F6',
                        color: '#374151',
                    }}>
                        {activeKeysTotal} chiavi attive
                    </span>
                    <button
                        type="button"
                        onClick={() => loadAll()}
                        className="btn btn-outline"
                        disabled={loading}
                        style={{ padding: '0.5rem 1rem', fontSize: '0.88rem', gap: '0.4rem' }}
                    >
                        <RefreshCw size={15} />
                        <span>Aggiorna</span>
                    </button>
                </div>
            </div>

            {/* Messaggi stato */}
            {message && (
                <div style={{
                    padding: '0.9rem 1.2rem',
                    borderRadius: '12px',
                    backgroundColor: message.type === 'error' ? '#FEE2E2' : '#DCFCE7',
                    color: message.type === 'error' ? '#B91C1C' : '#166534',
                    border: `1px solid ${message.type === 'error' ? '#FECACA' : '#BBF7D0'}`,
                    fontWeight: '600',
                    fontSize: '0.92rem',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.75rem',
                }}>
                    <span>{message.text}</span>
                    <button
                        type="button"
                        onClick={() => setMessage(null)}
                        style={{
                            background: 'none',
                            border: 'none',
                            cursor: 'pointer',
                            color: 'inherit',
                            padding: '2px',
                            display: 'flex',
                        }}
                        title="Chiudi messaggio"
                    >
                        <X size={16} />
                    </button>
                </div>
            )}

            {/* Banner chiave mostrata una sola volta */}
            {newKeyBanner && (
                <div
                    ref={bannerRef}
                    style={{
                        backgroundColor: '#FFFBEB',
                        border: '2px solid #F59E0B',
                        borderRadius: '16px',
                        padding: '1.35rem',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.85rem',
                        boxShadow: 'var(--shadow-md)',
                    }}
                >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem' }}>
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.65rem', color: '#92400E' }}>
                            <AlertTriangle size={22} style={{ flexShrink: 0, marginTop: '2px' }} />
                            <div>
                                <strong style={{ fontSize: '1rem' }}>
                                    Salva subito questa chiave API Bacheca ({newKeyBanner.participantName} — {newKeyBanner.keyName})
                                </strong>
                                <p style={{ margin: '0.2rem 0 0 0', fontSize: '0.88rem', lineHeight: '1.45' }}>
                                    Per motivi di sicurezza, la chiave in chiaro viene mostrata una sola volta e non sarà più recuperabile dal server.
                                </p>
                            </div>
                        </div>
                        <button
                            type="button"
                            onClick={() => setNewKeyBanner(null)}
                            style={{
                                background: 'none',
                                border: 'none',
                                cursor: 'pointer',
                                color: '#92400E',
                                padding: '4px',
                            }}
                            title="Chiudi avviso"
                        >
                            <X size={18} />
                        </button>
                    </div>

                    <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.75rem',
                        flexWrap: 'wrap',
                        backgroundColor: 'white',
                        border: '1px solid #FCD34D',
                        borderRadius: '10px',
                        padding: '0.75rem 1rem',
                    }}>
                        <code style={{
                            fontFamily: 'monospace',
                            fontSize: '0.95rem',
                            color: '#1F2937',
                            wordBreak: 'break-all',
                            flex: 1,
                        }}>
                            {newKeyBanner.rawKey}
                        </code>
                        <button
                            type="button"
                            onClick={() => handleCopyText(newKeyBanner.rawKey, 'banner-key')}
                            className="btn btn-primary"
                            style={{ padding: '0.55rem 1.1rem', fontSize: '0.88rem', gap: '0.45rem' }}
                        >
                            {copiedItemKey === 'banner-key' ? <Check size={16} /> : <Copy size={16} />}
                            <span>{copiedItemKey === 'banner-key' ? 'Copiata!' : 'Copia chiave'}</span>
                        </button>
                    </div>
                </div>
            )}

            {/* Form creazione partecipante */}
            <form
                onSubmit={handleCreateParticipant}
                style={{
                    backgroundColor: 'white',
                    borderRadius: '16px',
                    padding: '1.5rem',
                    boxShadow: 'var(--shadow-sm)',
                    border: '1px solid var(--color-border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '1.1rem',
                }}
            >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <h3 style={{ margin: 0, fontSize: '1.1rem', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <Plus size={18} /> Crea nuovo partecipante
                    </h3>
                    <span style={{ fontSize: '0.82rem', color: 'var(--color-text-muted)' }}>
                        Il token segnale per la sentinella viene generato automaticamente.
                    </span>
                </div>

                <div style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                    gap: '1rem',
                }}>
                    <div>
                        <label
                            htmlFor="bacheca-participant-name"
                            style={{ display: 'block', marginBottom: '0.4rem', fontWeight: '700', fontSize: '0.9rem', color: 'var(--color-text)' }}
                        >
                            Nome partecipante
                        </label>
                        <input
                            id="bacheca-participant-name"
                            type="text"
                            value={displayName}
                            onChange={(e) => handleDisplayNameChange(e.target.value)}
                            placeholder="Es. Muse Catering"
                            maxLength={100}
                            disabled={creatingParticipant}
                            style={{
                                width: '100%',
                                padding: '0.7rem 0.95rem',
                                borderRadius: '10px',
                                border: '1px solid var(--color-border)',
                                fontSize: '0.95rem',
                                backgroundColor: 'white',
                            }}
                        />
                    </div>

                    <div>
                        <label
                            htmlFor="bacheca-participant-slug"
                            style={{ display: 'block', marginBottom: '0.4rem', fontWeight: '700', fontSize: '0.9rem', color: 'var(--color-text)' }}
                        >
                            Slug identificativo
                        </label>
                        <input
                            id="bacheca-participant-slug"
                            type="text"
                            value={slug}
                            onChange={(e) => handleSlugChange(e.target.value)}
                            placeholder="Es. muse-catering"
                            maxLength={40}
                            disabled={creatingParticipant}
                            style={{
                                width: '100%',
                                padding: '0.7rem 0.95rem',
                                borderRadius: '10px',
                                border: '1px solid var(--color-border)',
                                fontSize: '0.95rem',
                                fontFamily: 'monospace',
                                backgroundColor: 'white',
                            }}
                        />
                    </div>

                    <div>
                        <label
                            htmlFor="bacheca-participant-owner"
                            style={{ display: 'block', marginBottom: '0.4rem', fontWeight: '700', fontSize: '0.9rem', color: 'var(--color-text)' }}
                        >
                            Titolare / Referente
                        </label>
                        <input
                            id="bacheca-participant-owner"
                            type="text"
                            value={ownerName}
                            onChange={(e) => setOwnerName(e.target.value)}
                            placeholder="Es. Marco Rossi"
                            maxLength={100}
                            disabled={creatingParticipant}
                            style={{
                                width: '100%',
                                padding: '0.7rem 0.95rem',
                                borderRadius: '10px',
                                border: '1px solid var(--color-border)',
                                fontSize: '0.95rem',
                                backgroundColor: 'white',
                            }}
                        />
                    </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                    <span style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                        Slug ammessi: lettere minuscole <code>a-z</code>, numeri <code>0-9</code> e trattini <code>-</code> (max 40 caratteri).
                    </span>
                    <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={creatingParticipant}
                        style={{ padding: '0.7rem 1.4rem', gap: '0.5rem' }}
                    >
                        {creatingParticipant ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                        <span>{creatingParticipant ? 'Creazione...' : 'Crea partecipante'}</span>
                    </button>
                </div>
            </form>

            {/* Lista partecipanti */}
            <div style={{
                backgroundColor: 'white',
                borderRadius: '16px',
                padding: '1.5rem',
                boxShadow: 'var(--shadow-sm)',
                border: '1px solid var(--color-border)',
            }}>
                <h3 style={{ margin: '0 0 1rem 0', fontSize: '1.1rem', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <Users size={18} /> Partecipanti Bacheca
                </h3>

                {loading ? (
                    <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                        Caricamento partecipanti...
                    </div>
                ) : participants.length === 0 ? (
                    <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                        Nessun partecipante registrato finora.
                    </div>
                ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                        {participants.map((p) => {
                            const signalUrl = api.getBachecaSignalUrl(p.signal_token);
                            const activeCount = activeCountByParticipant.get(p.id) || 0;
                            const isToggling = togglingId === p.id;
                            const urlCopied = copiedItemKey === `signal-url:${p.id}`;
                            const tokenCopied = copiedItemKey === `signal-token:${p.id}`;

                            return (
                                <div
                                    key={p.id}
                                    style={{
                                        border: '1px solid var(--color-border)',
                                        borderRadius: '14px',
                                        padding: '1.15rem',
                                        backgroundColor: p.active ? '#FCFAF7' : '#F9FAFB',
                                        opacity: p.active ? 1 : 0.85,
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: '0.9rem',
                                    }}
                                >
                                    <div style={{
                                        display: 'flex',
                                        justifyContent: 'space-between',
                                        alignItems: 'flex-start',
                                        flexWrap: 'wrap',
                                        gap: '0.75rem',
                                    }}>
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                                            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.55rem' }}>
                                                <strong style={{ fontSize: '1.05rem', color: 'var(--color-primary-dark)' }}>
                                                    {p.display_name}
                                                </strong>
                                                <code style={{
                                                    backgroundColor: 'rgba(0,0,0,0.06)',
                                                    padding: '0.15rem 0.5rem',
                                                    borderRadius: '6px',
                                                    fontSize: '0.82rem',
                                                    color: '#1F2937',
                                                }}>
                                                    {p.id}
                                                </code>
                                                <span style={{
                                                    padding: '0.2rem 0.65rem',
                                                    borderRadius: '999px',
                                                    fontSize: '0.78rem',
                                                    fontWeight: '700',
                                                    backgroundColor: p.active ? '#DCFCE7' : '#FEE2E2',
                                                    color: p.active ? '#166534' : '#B91C1C',
                                                }}>
                                                    {p.active ? 'Attivo' : 'Disattivato'}
                                                </span>
                                            </div>
                                            <div style={{ fontSize: '0.85rem', color: 'var(--color-text-muted)', display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
                                                <span>Referente: <strong>{p.owner_name}</strong></span>
                                                <span>Chiavi attive: <strong>{activeCount}/{maxKeysPerParticipant}</strong></span>
                                                <span>Inbox: <code>v{p.inbox_version ?? 0}</code></span>
                                                <span>Creato: {formatDateTimeItalian(p.created_at) || '-'}</span>
                                            </div>
                                        </div>

                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                                            <button
                                                type="button"
                                                onClick={() => scrollToKeyFormFor(p.id)}
                                                className="btn btn-outline"
                                                style={{ padding: '0.45rem 0.85rem', fontSize: '0.84rem', gap: '0.35rem' }}
                                            >
                                                <KeyRound size={14} />
                                                <span>Nuova chiave</span>
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => handleToggleParticipant(p)}
                                                disabled={isToggling}
                                                className="btn btn-outline"
                                                style={{
                                                    padding: '0.45rem 0.85rem',
                                                    fontSize: '0.84rem',
                                                    gap: '0.35rem',
                                                    borderColor: p.active ? '#DC2626' : '#16A34A',
                                                    color: p.active ? '#DC2626' : '#16A34A',
                                                }}
                                            >
                                                {isToggling ? <Loader2 size={14} className="animate-spin" /> : <Power size={14} />}
                                                <span>{p.active ? 'Disattiva' : 'Attiva'}</span>
                                            </button>
                                        </div>
                                    </div>

                                    {/* Signal URL + Token per sentinella */}
                                    <div style={{
                                        backgroundColor: 'white',
                                        border: '1px solid var(--color-border)',
                                        borderRadius: '10px',
                                        padding: '0.8rem 0.95rem',
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: '0.6rem',
                                    }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.82rem', fontWeight: '700', color: 'var(--color-primary-dark)' }}>
                                            <Radio size={15} />
                                            <span>Segnale sentinella (polling leggero senza autenticazione)</span>
                                        </div>

                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.65rem', flexWrap: 'wrap' }}>
                                            <div style={{ flex: 1, minWidth: '220px' }}>
                                                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginBottom: '2px' }}>URL Segnale</div>
                                                <code style={{ fontSize: '0.82rem', wordBreak: 'break-all', color: '#1F2937' }}>
                                                    {signalUrl}
                                                </code>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => handleCopyText(signalUrl, `signal-url:${p.id}`)}
                                                className="btn btn-outline"
                                                style={{ padding: '0.38rem 0.75rem', fontSize: '0.8rem', gap: '0.35rem' }}
                                            >
                                                {urlCopied ? <Check size={14} /> : <Copy size={14} />}
                                                <span>{urlCopied ? 'Copiato!' : 'Copia URL'}</span>
                                            </button>
                                        </div>

                                        <div style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'space-between',
                                            gap: '0.65rem',
                                            flexWrap: 'wrap',
                                            paddingTop: '0.45rem',
                                            borderTop: '1px dashed var(--color-border)',
                                        }}>
                                            <div style={{ flex: 1, minWidth: '220px' }}>
                                                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginBottom: '2px' }}>Token Segnale</div>
                                                <code style={{ fontSize: '0.82rem', wordBreak: 'break-all', color: '#374151' }}>
                                                    {p.signal_token}
                                                </code>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => handleCopyText(p.signal_token, `signal-token:${p.id}`)}
                                                className="btn btn-outline"
                                                style={{ padding: '0.38rem 0.75rem', fontSize: '0.8rem', gap: '0.35rem' }}
                                            >
                                                {tokenCopied ? <Check size={14} /> : <Copy size={14} />}
                                                <span>{tokenCopied ? 'Copiato!' : 'Copia token'}</span>
                                            </button>
                                        </div>

                                        {!p.active && (
                                            <div style={{ fontSize: '0.8rem', color: '#B91C1C', fontWeight: '600' }}>
                                                Partecipante disattivato: l&apos;endpoint segnale risponde 404 finché non viene riattivato.
                                            </div>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {/* Form generazione chiave API Bacheca */}
            <form
                ref={keyFormRef}
                onSubmit={handleCreateKey}
                style={{
                    backgroundColor: 'white',
                    borderRadius: '16px',
                    padding: '1.5rem',
                    boxShadow: 'var(--shadow-sm)',
                    border: '1px solid var(--color-border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '1.25rem',
                }}
            >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <h3 style={{ margin: 0, fontSize: '1.1rem', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <KeyRound size={18} /> Genera nuova chiave API partecipante
                    </h3>
                    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <button
                            type="button"
                            onClick={() => setSelectedScopes([...DEFAULT_MUSE_SCOPES])}
                            className="btn btn-outline"
                            style={{ padding: '0.35rem 0.8rem', fontSize: '0.8rem' }}
                        >
                            Predefiniti Muse
                        </button>
                        <button
                            type="button"
                            onClick={() => setSelectedScopes([...READ_ONLY_SCOPES])}
                            className="btn btn-outline"
                            style={{ padding: '0.35rem 0.8rem', fontSize: '0.8rem' }}
                        >
                            Solo lettura
                        </button>
                        <button
                            type="button"
                            onClick={() => setSelectedScopes([])}
                            className="btn btn-outline"
                            style={{ padding: '0.35rem 0.8rem', fontSize: '0.8rem' }}
                        >
                            Deseleziona tutti
                        </button>
                    </div>
                </div>

                <div style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
                    gap: '1rem',
                }}>
                    <div>
                        <label
                            htmlFor="bacheca-key-participant"
                            style={{ display: 'block', marginBottom: '0.4rem', fontWeight: '700', fontSize: '0.9rem', color: 'var(--color-text)' }}
                        >
                            Partecipante
                        </label>
                        <select
                            id="bacheca-key-participant"
                            value={selectedParticipantId}
                            onChange={(e) => setSelectedParticipantId(e.target.value)}
                            disabled={creatingKey || participants.length === 0}
                            style={{
                                width: '100%',
                                padding: '0.7rem 0.95rem',
                                borderRadius: '10px',
                                border: '1px solid var(--color-border)',
                                fontSize: '0.95rem',
                                backgroundColor: participants.length === 0 ? '#F3F4F6' : 'white',
                            }}
                        >
                            {participants.length === 0 ? (
                                <option value="">Nessun partecipante disponibile</option>
                            ) : (
                                participants.map((p) => {
                                    const count = activeCountByParticipant.get(p.id) || 0;
                                    return (
                                        <option key={p.id} value={p.id}>
                                            {p.display_name} ({p.id}) — {count}/{maxKeysPerParticipant} attive
                                        </option>
                                    );
                                })
                            )}
                        </select>
                    </div>

                    <div>
                        <label
                            htmlFor="bacheca-key-name"
                            style={{ display: 'block', marginBottom: '0.4rem', fontWeight: '700', fontSize: '0.9rem', color: 'var(--color-text)' }}
                        >
                            Nome chiave
                        </label>
                        <input
                            id="bacheca-key-name"
                            type="text"
                            value={keyName}
                            onChange={(e) => setKeyName(e.target.value)}
                            placeholder="Es. Sentinella Muse Catering, Client Principale..."
                            maxLength={80}
                            disabled={creatingKey || selectedParticipantLimitReached || participants.length === 0}
                            style={{
                                width: '100%',
                                padding: '0.7rem 0.95rem',
                                borderRadius: '10px',
                                border: '1px solid var(--color-border)',
                                fontSize: '0.95rem',
                                backgroundColor: selectedParticipantLimitReached || participants.length === 0 ? '#F3F4F6' : 'white',
                            }}
                        />
                    </div>
                </div>

                <div>
                    <span style={{ display: 'block', marginBottom: '0.6rem', fontWeight: '700', fontSize: '0.9rem', color: 'var(--color-text)' }}>
                        Permessi (Scopes)
                    </span>
                    <div style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                        gap: '0.65rem',
                    }}>
                        {BACHECA_SCOPES.map((item) => {
                            const checked = selectedScopes.includes(item.scope);
                            const disabled = creatingKey || selectedParticipantLimitReached || participants.length === 0;
                            return (
                                <label
                                    key={item.scope}
                                    style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '0.55rem',
                                        fontSize: '0.88rem',
                                        border: '1px solid var(--color-border)',
                                        borderRadius: '10px',
                                        padding: '0.65rem 0.85rem',
                                        backgroundColor: '#FCFAF7',
                                        cursor: disabled ? 'not-allowed' : 'pointer',
                                    }}
                                >
                                    <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={() => toggleScope(item.scope)}
                                        disabled={disabled}
                                    />
                                    <span>{item.label}</span>
                                    <code style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)', marginLeft: 'auto' }}>
                                        {item.scope}
                                    </code>
                                </label>
                            );
                        })}
                    </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
                    {selectedParticipantLimitReached && (
                        <span style={{ fontSize: '0.85rem', color: '#B91C1C', fontWeight: '600' }}>
                            Limite massimo di {maxKeysPerParticipant} chiavi attive raggiunto per questo partecipante. Revoca una chiave per crearne una nuova.
                        </span>
                    )}
                    <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={creatingKey || selectedParticipantLimitReached || participants.length === 0}
                        style={{ padding: '0.7rem 1.4rem', gap: '0.5rem' }}
                    >
                        {creatingKey ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                        <span>{creatingKey ? 'Generazione...' : 'Genera chiave Bacheca'}</span>
                    </button>
                </div>
            </form>

            {/* Elenco chiavi per partecipante */}
            <div style={{
                backgroundColor: 'white',
                borderRadius: '16px',
                padding: '1.5rem',
                boxShadow: 'var(--shadow-sm)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                flexDirection: 'column',
                gap: '1rem',
            }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                    <h3 style={{ margin: 0, fontSize: '1.1rem', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <ShieldCheck size={18} /> Chiavi API per partecipante
                    </h3>

                    {participants.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                            <button
                                type="button"
                                onClick={() => setKeysFilterParticipant('all')}
                                className={keysFilterParticipant === 'all' ? 'btn btn-primary' : 'btn btn-outline'}
                                style={{ padding: '0.35rem 0.75rem', fontSize: '0.8rem' }}
                            >
                                Tutti ({keys.length})
                            </button>
                            {participants.map((p) => {
                                const pKeys = keysByParticipant.get(p.id) || [];
                                const isSelected = keysFilterParticipant === p.id;
                                return (
                                    <button
                                        key={p.id}
                                        type="button"
                                        onClick={() => setKeysFilterParticipant(p.id)}
                                        className={isSelected ? 'btn btn-primary' : 'btn btn-outline'}
                                        style={{ padding: '0.35rem 0.75rem', fontSize: '0.8rem' }}
                                    >
                                        {p.display_name} ({pKeys.length})
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </div>

                {loading ? (
                    <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                        Caricamento chiavi API...
                    </div>
                ) : participants.length === 0 ? (
                    <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                        Crea prima un partecipante per poter generare chiavi API.
                    </div>
                ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
                        {visibleParticipantsForKeys.map((p) => {
                            const participantKeys = keysByParticipant.get(p.id) || [];
                            const activeCount = activeCountByParticipant.get(p.id) || 0;

                            return (
                                <div
                                    key={p.id}
                                    style={{
                                        border: '1px solid var(--color-border)',
                                        borderRadius: '14px',
                                        padding: '1rem 1.15rem',
                                        backgroundColor: '#FCFAF7',
                                    }}
                                >
                                    <div style={{
                                        display: 'flex',
                                        justifyContent: 'space-between',
                                        alignItems: 'center',
                                        flexWrap: 'wrap',
                                        gap: '0.5rem',
                                        marginBottom: '0.75rem',
                                    }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                                            <strong style={{ color: 'var(--color-primary-dark)', fontSize: '0.98rem' }}>
                                                {p.display_name}
                                            </strong>
                                            <code style={{
                                                backgroundColor: 'rgba(0,0,0,0.06)',
                                                padding: '0.15rem 0.45rem',
                                                borderRadius: '6px',
                                                fontSize: '0.78rem',
                                            }}>
                                                {p.id}
                                            </code>
                                        </div>
                                        <span style={{
                                            padding: '0.2rem 0.65rem',
                                            borderRadius: '999px',
                                            fontSize: '0.78rem',
                                            fontWeight: '700',
                                            backgroundColor: activeCount >= maxKeysPerParticipant ? '#FEE2E2' : 'rgba(155, 57, 61, 0.08)',
                                            color: activeCount >= maxKeysPerParticipant ? '#B91C1C' : 'var(--color-primary-dark)',
                                        }}>
                                            {activeCount} / {maxKeysPerParticipant} attive
                                        </span>
                                    </div>

                                    {participantKeys.length === 0 ? (
                                        <div style={{ padding: '0.9rem', textAlign: 'center', fontSize: '0.88rem', color: 'var(--color-text-muted)', backgroundColor: 'white', borderRadius: '10px', border: '1px dashed var(--color-border)' }}>
                                            Nessuna chiave emessa per questo partecipante.
                                        </div>
                                    ) : (
                                        <div style={{ overflowX: 'auto', backgroundColor: 'white', borderRadius: '10px', border: '1px solid var(--color-border)' }}>
                                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
                                                <thead>
                                                    <tr style={{ borderBottom: '2px solid var(--color-border)', textAlign: 'left', color: 'var(--color-text-muted)' }}>
                                                        <th style={{ padding: '0.7rem 0.65rem' }}>Nome</th>
                                                        <th style={{ padding: '0.7rem 0.65rem' }}>Prefisso</th>
                                                        <th style={{ padding: '0.7rem 0.65rem' }}>Permessi</th>
                                                        <th style={{ padding: '0.7rem 0.65rem' }}>Creata</th>
                                                        <th style={{ padding: '0.7rem 0.65rem' }}>Ultimo uso</th>
                                                        <th style={{ padding: '0.7rem 0.65rem' }}>Stato</th>
                                                        <th style={{ padding: '0.7rem 0.65rem', textAlign: 'right' }}>Azioni</th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {participantKeys.map((k) => {
                                                        const isRevoked = Boolean(k.revoked_at);
                                                        return (
                                                            <tr key={k.id} style={{ borderBottom: '1px solid var(--color-border)', opacity: isRevoked ? 0.65 : 1 }}>
                                                                <td style={{ padding: '0.75rem 0.65rem', fontWeight: '700', color: 'var(--color-text)' }}>
                                                                    {k.name}
                                                                </td>
                                                                <td style={{ padding: '0.75rem 0.65rem' }}>
                                                                    <code style={{
                                                                        backgroundColor: 'rgba(0,0,0,0.05)',
                                                                        padding: '0.2rem 0.45rem',
                                                                        borderRadius: '6px',
                                                                        fontSize: '0.8rem',
                                                                    }}>
                                                                        {k.key_prefix}...
                                                                    </code>
                                                                </td>
                                                                <td style={{ padding: '0.75rem 0.65rem' }}>
                                                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem', maxWidth: '300px' }}>
                                                                        {(k.scopes || []).map((s) => (
                                                                            <span
                                                                                key={s}
                                                                                style={{
                                                                                    fontSize: '0.73rem',
                                                                                    padding: '0.15rem 0.48rem',
                                                                                    borderRadius: '999px',
                                                                                    backgroundColor: 'rgba(155, 57, 61, 0.08)',
                                                                                    color: 'var(--color-primary-dark)',
                                                                                    fontWeight: '600',
                                                                                }}
                                                                            >
                                                                                {SCOPE_LABELS[s] || s}
                                                                            </span>
                                                                        ))}
                                                                    </div>
                                                                </td>
                                                                <td style={{ padding: '0.75rem 0.65rem', whiteSpace: 'nowrap', color: 'var(--color-text-muted)' }}>
                                                                    {formatDateTimeItalian(k.created_at) || '-'}
                                                                </td>
                                                                <td style={{ padding: '0.75rem 0.65rem', whiteSpace: 'nowrap', color: 'var(--color-text-muted)' }}>
                                                                    {k.last_used_at ? formatDateTimeItalian(k.last_used_at) : 'Mai utilizzata'}
                                                                </td>
                                                                <td style={{ padding: '0.75rem 0.65rem' }}>
                                                                    <span style={{
                                                                        padding: '0.22rem 0.6rem',
                                                                        borderRadius: '999px',
                                                                        fontSize: '0.76rem',
                                                                        fontWeight: '700',
                                                                        backgroundColor: isRevoked ? '#FEE2E2' : '#DCFCE7',
                                                                        color: isRevoked ? '#B91C1C' : '#166534',
                                                                    }}>
                                                                        {isRevoked ? 'Revocata' : 'Attiva'}
                                                                    </span>
                                                                </td>
                                                                <td style={{ padding: '0.75rem 0.65rem', textAlign: 'right' }}>
                                                                    {!isRevoked ? (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => setKeyToRevoke(k)}
                                                                            disabled={revokingId === k.id}
                                                                            className="btn btn-outline"
                                                                            style={{
                                                                                padding: '0.38rem 0.8rem',
                                                                                fontSize: '0.8rem',
                                                                                borderColor: '#DC2626',
                                                                                color: '#DC2626',
                                                                                gap: '0.35rem',
                                                                            }}
                                                                        >
                                                                            <Trash2 size={14} />
                                                                            <span>{revokingId === k.id ? 'Revoca...' : 'Revoca'}</span>
                                                                        </button>
                                                                    ) : (
                                                                        <span style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
                                                                            {formatDateTimeItalian(k.revoked_at)}
                                                                        </span>
                                                                    )}
                                                                </td>
                                                            </tr>
                                                        );
                                                    })}
                                                </tbody>
                                            </table>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {/* Registro Audit recente */}
            <div style={{
                backgroundColor: 'white',
                borderRadius: '16px',
                padding: '1.5rem',
                boxShadow: 'var(--shadow-sm)',
                border: '1px solid var(--color-border)',
            }}>
                <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '0.75rem',
                    marginBottom: '1rem',
                }}>
                    <h3 style={{ margin: 0, fontSize: '1.1rem', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <History size={18} /> Registro Audit recente
                    </h3>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <label htmlFor="bacheca-audit-limit" style={{ fontSize: '0.84rem', color: 'var(--color-text-muted)', fontWeight: '600' }}>
                            Mostra ultimi
                        </label>
                        <select
                            id="bacheca-audit-limit"
                            value={auditLimit}
                            onChange={(e) => handleAuditLimitChange(Number(e.target.value))}
                            disabled={auditLoading}
                            style={{
                                padding: '0.35rem 0.65rem',
                                borderRadius: '8px',
                                border: '1px solid var(--color-border)',
                                fontSize: '0.85rem',
                                backgroundColor: 'white',
                            }}
                        >
                            <option value={25}>25 eventi</option>
                            <option value={50}>50 eventi</option>
                            <option value={100}>100 eventi</option>
                        </select>
                    </div>
                </div>

                {loading || auditLoading ? (
                    <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                        Caricamento registro audit...
                    </div>
                ) : auditEntries.length === 0 ? (
                    <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                        Nessun evento registrato finora.
                    </div>
                ) : (
                    <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
                            <thead>
                                <tr style={{ borderBottom: '2px solid var(--color-border)', textAlign: 'left', color: 'var(--color-text-muted)' }}>
                                    <th style={{ padding: '0.7rem 0.6rem' }}>Data e ora</th>
                                    <th style={{ padding: '0.7rem 0.6rem' }}>Attore</th>
                                    <th style={{ padding: '0.7rem 0.6rem' }}>Azione</th>
                                    <th style={{ padding: '0.7rem 0.6rem' }}>Dettagli</th>
                                </tr>
                            </thead>
                            <tbody>
                                {auditEntries.map((entry) => {
                                    const actorStyle = ACTOR_TYPE_STYLES[entry.actor_type] || ACTOR_TYPE_STYLES.system;
                                    const actionLabel = AUDIT_ACTION_LABELS[entry.action] || entry.action;

                                    return (
                                        <tr key={entry.id} style={{ borderBottom: '1px solid var(--color-border)' }}>
                                            <td style={{ padding: '0.75rem 0.6rem', whiteSpace: 'nowrap', color: 'var(--color-text-muted)' }}>
                                                {formatDateTimeItalian(entry.created_at) || '-'}
                                            </td>
                                            <td style={{ padding: '0.75rem 0.6rem', whiteSpace: 'nowrap' }}>
                                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                                    <span style={{
                                                        padding: '0.16rem 0.55rem',
                                                        borderRadius: '999px',
                                                        fontSize: '0.74rem',
                                                        fontWeight: '700',
                                                        backgroundColor: actorStyle.bg,
                                                        color: actorStyle.color,
                                                    }}>
                                                        {actorStyle.label}
                                                    </span>
                                                    <span style={{ fontWeight: '600', color: 'var(--color-text)' }}>
                                                        {entry.actor_label || entry.actor_participant_id || '-'}
                                                    </span>
                                                </div>
                                            </td>
                                            <td style={{ padding: '0.75rem 0.6rem', fontWeight: '600', color: 'var(--color-primary-dark)', whiteSpace: 'nowrap' }}>
                                                {actionLabel}
                                            </td>
                                            <td style={{ padding: '0.75rem 0.6rem', color: 'var(--color-text-muted)', fontSize: '0.84rem' }}>
                                                {formatAuditDetail(entry)}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>

            {/* Modale conferma revoca */}
            {keyToRevoke && (
                <div
                    className="modal-overlay"
                    onClick={() => setKeyToRevoke(null)}
                    style={{ zIndex: 6000 }}
                >
                    <div
                        className="modal-content bounce-in"
                        onClick={(e) => e.stopPropagation()}
                        style={{ maxWidth: '440px', padding: '1.75rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}
                    >
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '1rem' }}>
                            <div style={{
                                width: '44px',
                                height: '44px',
                                borderRadius: '12px',
                                backgroundColor: 'rgba(220, 38, 38, 0.12)',
                                color: '#dc2626',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                            }}>
                                <Trash2 size={20} />
                            </div>
                            <div style={{ flex: 1 }}>
                                <h3 style={{ margin: '0 0 0.35rem 0', fontSize: '1.15rem', color: 'var(--color-primary-dark)' }}>
                                    Conferma revoca chiave Bacheca
                                </h3>
                                <p style={{ margin: 0, fontSize: '0.9rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
                                    Sei sicuro di voler revocare la chiave <strong>{keyToRevoke.name}</strong> (<code>{keyToRevoke.key_prefix}...</code>) del partecipante <strong>{keyToRevoke.participant_id}</strong>?
                                    Il partecipante non potrà più autenticarsi con questa chiave.
                                </p>
                            </div>
                        </div>

                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem' }}>
                            <button
                                type="button"
                                className="btn btn-outline"
                                onClick={() => setKeyToRevoke(null)}
                                style={{ padding: '0.6rem 1.15rem', fontSize: '0.9rem' }}
                            >
                                Annulla
                            </button>
                            <button
                                type="button"
                                className="btn btn-primary"
                                onClick={confirmRevoke}
                                style={{
                                    padding: '0.6rem 1.15rem',
                                    fontSize: '0.9rem',
                                    backgroundColor: '#dc2626',
                                    background: '#dc2626',
                                }}
                            >
                                Revoca chiave
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default BachecaManager;
