import React, { useEffect, useState } from 'react';
import {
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
} from 'lucide-react';
import { api } from '../../services/api';
import { formatDateTimeItalian } from '../../utils/dateFormatting';

const SCOPE_GROUPS = [
    {
        resource: 'quotes',
        label: 'Preventivi',
        actions: [
            { scope: 'quotes:read', label: 'Lettura' },
            { scope: 'quotes:write', label: 'Scrittura' },
            { scope: 'quotes:delete', label: 'Cancellazione' },
        ],
    },
    {
        resource: 'products',
        label: 'Prodotti',
        actions: [
            { scope: 'products:read', label: 'Lettura' },
            { scope: 'products:write', label: 'Scrittura' },
            { scope: 'products:delete', label: 'Cancellazione' },
        ],
    },
    {
        resource: 'caterings',
        label: 'Pacchetti',
        actions: [
            { scope: 'caterings:read', label: 'Lettura' },
            { scope: 'caterings:write', label: 'Scrittura' },
            { scope: 'caterings:delete', label: 'Cancellazione' },
        ],
    },
];

const ALL_SCOPES = SCOPE_GROUPS.flatMap((g) => g.actions.map((a) => a.scope));
const READ_ONLY_SCOPES = SCOPE_GROUPS.map((g) => `${g.resource}:read`);

const SCOPE_LABELS = Object.fromEntries(
    SCOPE_GROUPS.flatMap((g) =>
        g.actions.map((a) => [a.scope, `${g.label}: ${a.label}`])
    )
);

const AgentKeysManager = () => {
    const [keys, setKeys] = useState([]);
    const [activeCount, setActiveCount] = useState(0);
    const [maxKeys, setMaxKeys] = useState(10);
    const [loading, setLoading] = useState(true);
    const [creating, setCreating] = useState(false);
    const [revokingId, setRevokingId] = useState(null);
    const [keyToRevoke, setKeyToRevoke] = useState(null);

    const [name, setName] = useState('');
    const [selectedScopes, setSelectedScopes] = useState([...READ_ONLY_SCOPES]);
    const [newRawKey, setNewRawKey] = useState(null);
    const [copied, setCopied] = useState(false);
    const [message, setMessage] = useState(null);

    const fetchKeys = async () => {
        setLoading(true);
        try {
            const data = await api.getAgentKeys();
            setKeys(data.keys || []);
            setActiveCount(data.active_count ?? 0);
            setMaxKeys(data.max_active_keys ?? 10);
        } catch (err) {
            console.error('Errore nel recupero delle chiavi API:', err);
            setMessage({ type: 'error', text: err.message || 'Errore nel caricamento delle chiavi API' });
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        let cancelled = false;
        api.getAgentKeys()
            .then((data) => {
                if (cancelled) return;
                setKeys(data.keys || []);
                setActiveCount(data.active_count ?? 0);
                setMaxKeys(data.max_active_keys ?? 10);
            })
            .catch((err) => {
                if (cancelled) return;
                console.error('Errore nel recupero delle chiavi API:', err);
                setMessage({ type: 'error', text: err.message || 'Errore nel caricamento delle chiavi API' });
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const toggleScope = (scope) => {
        setSelectedScopes((prev) =>
            prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
        );
    };

    const handleCreateKey = async (e) => {
        e.preventDefault();
        setMessage(null);

        const trimmedName = name.trim();
        if (!trimmedName) {
            setMessage({ type: 'error', text: 'Inserisci un nome identificativo per la chiave API.' });
            return;
        }
        if (selectedScopes.length === 0) {
            setMessage({ type: 'error', text: 'Seleziona almeno un permesso per la chiave API.' });
            return;
        }

        setCreating(true);
        try {
            const data = await api.createAgentKey({
                name: trimmedName,
                scopes: selectedScopes,
            });
            setNewRawKey(data.api_key);
            setCopied(false);
            setName('');
            setMessage({ type: 'success', text: `Chiave "${data.key?.name || trimmedName}" creata con successo.` });
            await fetchKeys();
        } catch (err) {
            console.error('Errore creazione chiave API:', err);
            setMessage({ type: 'error', text: err.message || 'Errore durante la creazione della chiave API' });
        } finally {
            setCreating(false);
        }
    };

    const handleCopyKey = async () => {
        if (!newRawKey) return;
        try {
            await navigator.clipboard.writeText(newRawKey);
            setCopied(true);
            setTimeout(() => setCopied(false), 2500);
        } catch (err) {
            console.error('Errore copia negli appunti:', err);
            setMessage({ type: 'error', text: 'Impossibile copiare automaticamente. Seleziona e copia manualmente la chiave.' });
        }
    };

    const confirmRevoke = async () => {
        if (!keyToRevoke) return;
        const target = keyToRevoke;
        setKeyToRevoke(null);
        setRevokingId(target.id);
        setMessage(null);
        try {
            await api.revokeAgentKey(target.id);
            setMessage({ type: 'success', text: `Chiave "${target.name}" revocata con successo.` });
            await fetchKeys();
        } catch (err) {
            console.error('Errore revoca chiave:', err);
            setMessage({ type: 'error', text: err.message || 'Errore durante la revoca della chiave' });
        } finally {
            setRevokingId(null);
        }
    };

    const limitReached = activeCount >= maxKeys;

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
                        <KeyRound size={22} />
                    </div>
                    <div>
                        <h2 style={{ margin: 0, fontSize: '1.35rem', color: 'var(--color-primary-dark)' }}>
                            Chiavi API Agent
                        </h2>
                        <p style={{ margin: '0.2rem 0 0 0', fontSize: '0.9rem', color: 'var(--color-text-muted)' }}>
                            Gestisci le chiavi di accesso per integrazioni esterne (es. OrderMaster / agenti automatici) su <code>/api/agent</code>.
                        </p>
                    </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                    <span style={{
                        padding: '0.45rem 0.9rem',
                        borderRadius: '999px',
                        fontSize: '0.85rem',
                        fontWeight: '700',
                        backgroundColor: limitReached ? 'rgba(220, 38, 38, 0.1)' : 'rgba(155, 57, 61, 0.08)',
                        color: limitReached ? '#b91c1c' : 'var(--color-primary-dark)',
                    }}>
                        {activeCount} / {maxKeys} chiavi attive
                    </span>
                    <button
                        type="button"
                        onClick={fetchKeys}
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
                }}>
                    {message.text}
                </div>
            )}

            {/* Banner chiave mostrata una sola volta */}
            {newRawKey && (
                <div style={{
                    backgroundColor: '#FFFBEB',
                    border: '2px solid #F59E0B',
                    borderRadius: '16px',
                    padding: '1.35rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.85rem',
                    boxShadow: 'var(--shadow-md)',
                }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', color: '#92400E' }}>
                            <AlertTriangle size={22} />
                            <div>
                                <strong style={{ fontSize: '1rem' }}>Salva subito questa chiave API</strong>
                                <p style={{ margin: '0.15rem 0 0 0', fontSize: '0.88rem' }}>
                                    Per motivi di sicurezza, la chiave in chiaro viene mostrata una sola volta e non sarà più recuperabile.
                                </p>
                            </div>
                        </div>
                        <button
                            type="button"
                            onClick={() => setNewRawKey(null)}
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
                            {newRawKey}
                        </code>
                        <button
                            type="button"
                            onClick={handleCopyKey}
                            className="btn btn-primary"
                            style={{ padding: '0.55rem 1.1rem', fontSize: '0.88rem', gap: '0.45rem' }}
                        >
                            {copied ? <Check size={16} /> : <Copy size={16} />}
                            <span>{copied ? 'Copiata!' : 'Copia chiave'}</span>
                        </button>
                    </div>
                </div>
            )}

            {/* Form creazione chiave */}
            <form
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
                        <Plus size={18} /> Crea nuova chiave API
                    </h3>
                    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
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
                            onClick={() => setSelectedScopes([...ALL_SCOPES])}
                            className="btn btn-outline"
                            style={{ padding: '0.35rem 0.8rem', fontSize: '0.8rem' }}
                        >
                            Tutti i permessi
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

                <div>
                    <label
                        htmlFor="agent-key-name"
                        style={{ display: 'block', marginBottom: '0.4rem', fontWeight: '700', fontSize: '0.9rem', color: 'var(--color-text)' }}
                    >
                        Nome chiave
                    </label>
                    <input
                        id="agent-key-name"
                        type="text"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Es. OrderMaster Produzione, Assistente Preventivi..."
                        maxLength={100}
                        disabled={creating || limitReached}
                        style={{
                            width: '100%',
                            padding: '0.7rem 0.95rem',
                            borderRadius: '10px',
                            border: '1px solid var(--color-border)',
                            fontSize: '0.95rem',
                            backgroundColor: limitReached ? '#F3F4F6' : 'white',
                        }}
                    />
                </div>

                <div>
                    <span style={{ display: 'block', marginBottom: '0.6rem', fontWeight: '700', fontSize: '0.9rem', color: 'var(--color-text)' }}>
                        Permessi (Scopes)
                    </span>
                    <div style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                        gap: '0.9rem',
                    }}>
                        {SCOPE_GROUPS.map((group) => (
                            <div
                                key={group.resource}
                                style={{
                                    border: '1px solid var(--color-border)',
                                    borderRadius: '12px',
                                    padding: '0.9rem 1rem',
                                    backgroundColor: '#FCFAF7',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: '0.55rem',
                                }}
                            >
                                <div style={{ fontWeight: '700', color: 'var(--color-primary-dark)', fontSize: '0.95rem' }}>
                                    {group.label}
                                </div>
                                {group.actions.map((action) => {
                                    const checked = selectedScopes.includes(action.scope);
                                    return (
                                        <label
                                            key={action.scope}
                                            style={{
                                                display: 'flex',
                                                alignItems: 'center',
                                                gap: '0.55rem',
                                                fontSize: '0.88rem',
                                                cursor: limitReached ? 'not-allowed' : 'pointer',
                                            }}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={checked}
                                                onChange={() => toggleScope(action.scope)}
                                                disabled={creating || limitReached}
                                            />
                                            <span>{action.label}</span>
                                            <code style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginLeft: 'auto' }}>
                                                {action.scope}
                                            </code>
                                        </label>
                                    );
                                })}
                            </div>
                        ))}
                    </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
                    {limitReached && (
                        <span style={{ fontSize: '0.85rem', color: '#B91C1C', fontWeight: '600' }}>
                            Limite massimo di {maxKeys} chiavi attive raggiunto. Revoca una chiave per crearne una nuova.
                        </span>
                    )}
                    <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={creating || limitReached}
                        style={{ padding: '0.7rem 1.4rem', gap: '0.5rem' }}
                    >
                        {creating ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                        <span>{creating ? 'Generazione...' : 'Genera chiave API'}</span>
                    </button>
                </div>
            </form>

            {/* Lista chiavi */}
            <div style={{
                backgroundColor: 'white',
                borderRadius: '16px',
                padding: '1.5rem',
                boxShadow: 'var(--shadow-sm)',
                border: '1px solid var(--color-border)',
            }}>
                <h3 style={{ margin: '0 0 1rem 0', fontSize: '1.1rem', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <ShieldCheck size={18} /> Elenco chiavi emesse
                </h3>

                {loading ? (
                    <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                        Caricamento chiavi API...
                    </div>
                ) : keys.length === 0 ? (
                    <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
                        Nessuna chiave API creata finora.
                    </div>
                ) : (
                    <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
                            <thead>
                                <tr style={{ borderBottom: '2px solid var(--color-border)', textAlign: 'left', color: 'var(--color-text-muted)' }}>
                                    <th style={{ padding: '0.75rem 0.6rem' }}>Nome</th>
                                    <th style={{ padding: '0.75rem 0.6rem' }}>Prefisso</th>
                                    <th style={{ padding: '0.75rem 0.6rem' }}>Permessi</th>
                                    <th style={{ padding: '0.75rem 0.6rem' }}>Creata</th>
                                    <th style={{ padding: '0.75rem 0.6rem' }}>Ultimo uso</th>
                                    <th style={{ padding: '0.75rem 0.6rem' }}>Stato</th>
                                    <th style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>Azioni</th>
                                </tr>
                            </thead>
                            <tbody>
                                {keys.map((k) => {
                                    const isRevoked = Boolean(k.revoked_at);
                                    return (
                                        <tr key={k.id} style={{ borderBottom: '1px solid var(--color-border)', opacity: isRevoked ? 0.65 : 1 }}>
                                            <td style={{ padding: '0.85rem 0.6rem', fontWeight: '700', color: 'var(--color-text)' }}>
                                                {k.name}
                                            </td>
                                            <td style={{ padding: '0.85rem 0.6rem' }}>
                                                <code style={{
                                                    backgroundColor: 'rgba(0,0,0,0.05)',
                                                    padding: '0.2rem 0.45rem',
                                                    borderRadius: '6px',
                                                    fontSize: '0.82rem',
                                                }}>
                                                    {k.key_prefix}...
                                                </code>
                                            </td>
                                            <td style={{ padding: '0.85rem 0.6rem' }}>
                                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', maxWidth: '320px' }}>
                                                    {(k.scopes || []).map((s) => (
                                                        <span
                                                            key={s}
                                                            style={{
                                                                fontSize: '0.75rem',
                                                                padding: '0.15rem 0.5rem',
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
                                            <td style={{ padding: '0.85rem 0.6rem', whiteSpace: 'nowrap', color: 'var(--color-text-muted)' }}>
                                                {formatDateTimeItalian(k.created_at) || '-'}
                                            </td>
                                            <td style={{ padding: '0.85rem 0.6rem', whiteSpace: 'nowrap', color: 'var(--color-text-muted)' }}>
                                                {k.last_used_at ? formatDateTimeItalian(k.last_used_at) : 'Mai utilizzata'}
                                            </td>
                                            <td style={{ padding: '0.85rem 0.6rem' }}>
                                                <span style={{
                                                    padding: '0.25rem 0.65rem',
                                                    borderRadius: '999px',
                                                    fontSize: '0.78rem',
                                                    fontWeight: '700',
                                                    backgroundColor: isRevoked ? '#FEE2E2' : '#DCFCE7',
                                                    color: isRevoked ? '#B91C1C' : '#166534',
                                                }}>
                                                    {isRevoked ? 'Revocata' : 'Attiva'}
                                                </span>
                                            </td>
                                            <td style={{ padding: '0.85rem 0.6rem', textAlign: 'right' }}>
                                                {!isRevoked ? (
                                                    <button
                                                        type="button"
                                                        onClick={() => setKeyToRevoke(k)}
                                                        disabled={revokingId === k.id}
                                                        className="btn btn-outline"
                                                        style={{
                                                            padding: '0.4rem 0.85rem',
                                                            fontSize: '0.82rem',
                                                            borderColor: '#DC2626',
                                                            color: '#DC2626',
                                                            gap: '0.35rem',
                                                        }}
                                                    >
                                                        <Trash2 size={14} />
                                                        <span>{revokingId === k.id ? 'Revoca...' : 'Revoca'}</span>
                                                    </button>
                                                ) : (
                                                    <span style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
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
                                    Conferma revoca chiave
                                </h3>
                                <p style={{ margin: 0, fontSize: '0.9rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
                                    Sei sicuro di voler revocare la chiave <strong>{keyToRevoke.name}</strong> (<code>{keyToRevoke.key_prefix}...</code>)?
                                    Tutti gli agenti che la utilizzano smetteranno immediatamente di funzionare.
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

export default AgentKeysManager;
