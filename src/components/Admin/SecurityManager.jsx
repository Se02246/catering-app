import React, { useCallback, useEffect, useState } from 'react';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import {
    AlertTriangle,
    CheckCircle2,
    Fingerprint,
    History,
    Loader2,
    LogOut,
    MonitorSmartphone,
    Plus,
    RefreshCw,
    ShieldCheck,
    Trash2,
    UserPlus,
    Users,
    UserX,
    X,
} from 'lucide-react';
import { api } from '../../services/api';
import { useAdminAuth } from '../../context/AdminAuthContext';
import { formatDateTimeItalian } from '../../utils/dateFormatting';

const EVENT_LABELS = {
    passkey_registered: 'Passkey registrata',
    passkey_login_success: 'Accesso con Passkey',
    passkey_login_failed: 'Accesso Passkey fallito',
    passkey_clone_suspected: 'Anomalia counter Passkey (possibile clone)',
    passkey_revoked: 'Passkey revocata',
    email_code_requested: 'Codice email richiesto',
    email_code_request_unknown: 'Richiesta codice (email sconosciuta)',
    email_code_request_disabled: 'Richiesta codice (account disabilitato)',
    email_code_verified: 'Codice email verificato',
    email_code_failed: 'Codice email errato',
    email_code_locked: 'Codice email invalidato (troppi tentativi)',
    admin_invited: 'Nuovo admin invitato',
    admin_disabled: 'Admin disabilitato',
    session_revoked: 'Sessione revocata',
    sessions_revoked_all: 'Sessioni revocate in blocco',
    logout: 'Disconnessione',
    legacy_login_success: 'Accesso transizione password',
    legacy_login_failed: 'Accesso password fallito',
    legacy_login_blocked: 'Accesso password bloccato (disattivato)',
    csrf_rejected: 'Richiesta bloccata (CSRF)',
};

const METHOD_LABELS = {
    passkey: 'Passkey',
    email_code: 'Codice Email',
    legacy_password: 'Password (transizione)',
};

const cardStyle = {
    backgroundColor: 'white',
    borderRadius: '14px',
    padding: '1.5rem',
    boxShadow: 'var(--shadow-sm)',
    border: '1px solid var(--color-border)',
    marginBottom: '1.5rem',
};

const SecurityManager = () => {
    const { refreshSession, logout } = useAdminAuth();
    const webauthnSupported = typeof window !== 'undefined' && browserSupportsWebAuthn();

    const [overview, setOverview] = useState(null);
    const [loading, setLoading] = useState(true);
    const [busyAction, setBusyAction] = useState('');
    const [message, setMessage] = useState(null);

    // Registra Passkey
    const [deviceName, setDeviceName] = useState('');

    // Invita nuovo admin
    const [inviteEmail, setInviteEmail] = useState('');
    const [inviteDisplayName, setInviteDisplayName] = useState('');

    // Conferma azione distruttiva
    const [confirmModal, setConfirmModal] = useState(null);

    const loadOverview = useCallback(async () => {
        setLoading(true);
        try {
            const data = await api.getSecurityOverview(50);
            setOverview(data);
        } catch (err) {
            setMessage({ type: 'error', text: err.message || 'Errore nel caricamento dati sicurezza' });
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        let cancelled = false;
        api.getSecurityOverview(50)
            .then((data) => {
                if (!cancelled) setOverview(data);
            })
            .catch((err) => {
                if (!cancelled) {
                    setMessage({ type: 'error', text: err.message || 'Errore nel caricamento dati sicurezza' });
                }
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const handleRegisterPasskey = async (e) => {
        e.preventDefault();
        setMessage(null);
        if (!webauthnSupported) {
            setMessage({
                type: 'error',
                text: 'Questo browser non supporta WebAuthn/Passkey.',
            });
            return;
        }
        setBusyAction('register_passkey');
        try {
            const { challenge_id, options } = await api.getPasskeyRegisterOptions();
            const attestation = await startRegistration({ optionsJSON: options });
            await api.verifyPasskeyRegister(challenge_id, attestation, deviceName.trim());
            setDeviceName('');
            setMessage({
                type: 'success',
                text: 'Passkey registrata correttamente. L\'accesso con password legacy è ora disattivato automaticamente.',
            });
            await Promise.all([loadOverview(), refreshSession()]);
        } catch (err) {
            const text =
                err?.name === 'NotAllowedError'
                    ? 'Registrazione annullata sul dispositivo.'
                    : err?.name === 'InvalidStateError'
                      ? 'Questa Passkey è già registrata su questo dispositivo.'
                      : err.message || 'Errore durante la registrazione della Passkey.';
            setMessage({ type: 'error', text });
        } finally {
            setBusyAction('');
        }
    };

    const handleInviteAdmin = async (e) => {
        e.preventDefault();
        setMessage(null);
        const trimmedEmail = inviteEmail.trim();
        if (!trimmedEmail) return;

        setBusyAction('invite_admin');
        try {
            const res = await api.inviteAdmin({
                email: trimmedEmail,
                display_name: inviteDisplayName.trim() || undefined,
            });
            setInviteEmail('');
            setInviteDisplayName('');
            setMessage({
                type: res.email_warning ? 'warning' : 'success',
                text: res.email_warning
                    ? res.email_warning
                    : `Invito inviato a ${trimmedEmail}. Riceverà un codice monouso a 6 cifre (valido 10 minuti) per registrare la sua Passkey.`,
            });
            await loadOverview();
        } catch (err) {
            setMessage({ type: 'error', text: err.message || 'Impossibile invitare l\'amministratore.' });
        } finally {
            setBusyAction('');
        }
    };

    const executeConfirmedAction = async () => {
        if (!confirmModal) return;
        const { kind, target } = confirmModal;
        setConfirmModal(null);
        setMessage(null);
        setBusyAction(`${kind}:${target?.id || 'all'}`);

        try {
            if (kind === 'revoke_passkey') {
                const res = await api.revokePasskey(target.id);
                setMessage({
                    type: 'success',
                    text:
                        res.remaining_passkeys_for_user === 0
                            ? `Passkey "${target.device_name}" revocata. Attenzione: questo account non ha più passkey attive (potrà comunque rientrare con codice email).`
                            : `Passkey "${target.device_name}" revocata correttamente.`,
                });
                await loadOverview();
            } else if (kind === 'revoke_session') {
                const res = await api.revokeSession(target.id);
                if (res.revoked_current) {
                    window.location.href = '/login';
                    return;
                }
                setMessage({ type: 'success', text: 'Sessione revocata correttamente.' });
                await loadOverview();
            } else if (kind === 'revoke_other_sessions') {
                const res = await api.revokeAllSessions(true);
                setMessage({
                    type: 'success',
                    text: `Revocate ${res.revoked_count} altre sessioni attive.`,
                });
                await loadOverview();
            } else if (kind === 'revoke_all_sessions') {
                await api.revokeAllSessions(false);
                await logout();
                window.location.href = '/login';
                return;
            } else if (kind === 'disable_admin') {
                await api.disableAdmin(target.id);
                setMessage({
                    type: 'success',
                    text: `Amministratore ${target.email} disabilitato e tutte le sue sessioni/passkey revocate.`,
                });
                await loadOverview();
            }
        } catch (err) {
            setMessage({ type: 'error', text: err.message || 'Operazione non riuscita.' });
        } finally {
            setBusyAction('');
        }
    };

    const policy = overview?.policy;
    const admins = overview?.admins || [];
    const passkeys = overview?.passkeys || [];
    const sessions = overview?.sessions || [];
    const audit = overview?.audit || [];
    const currentUser = overview?.current_user;

    return (
        <div style={{ maxWidth: '1040px', margin: '0 auto' }}>
            {/* Header & refresh */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1.25rem' }}>
                <div>
                    <h2 style={{ margin: '0 0 0.25rem 0', fontSize: '1.35rem', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                        <ShieldCheck size={22} style={{ color: 'var(--color-primary)' }} />
                        Sicurezza e Accessi Admin
                    </h2>
                    <p style={{ margin: 0, fontSize: '0.9rem', color: 'var(--color-text-muted)' }}>
                        Gestisci Passkey, amministratori autorizzati, sessioni attive e registro audit.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={loadOverview}
                    className="btn btn-outline"
                    style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', padding: '0.55rem 1rem' }}
                    disabled={loading}
                >
                    <RefreshCw size={16} className={loading ? 'spin' : ''} />
                    Aggiorna
                </button>
            </div>

            {/* Banner transizione se 0 passkey o ADMIN_EMAIL non configurata */}
            {policy && (policy.legacy_login_enabled || !policy.admin_email_configured) && (
                <div
                    style={{
                        backgroundColor: '#FFFBEB',
                        border: '1px solid #F59E0B',
                        color: '#92400E',
                        borderRadius: '12px',
                        padding: '1rem 1.25rem',
                        marginBottom: '1.25rem',
                        display: 'flex',
                        gap: '0.85rem',
                        alignItems: 'flex-start',
                    }}
                >
                    <AlertTriangle size={22} style={{ flexShrink: 0, marginTop: '2px', color: '#D97706' }} />
                    <div style={{ fontSize: '0.9rem', lineHeight: '1.5' }}>
                        {policy.legacy_login_enabled && (
                            <p style={{ margin: '0 0 0.35rem 0' }}>
                                <strong>Accesso password legacy ancora attivo (transizione):</strong> registra subito almeno una Passkey qui sotto per disattivare automaticamente il vecchio login con password.
                            </p>
                        )}
                        {!policy.admin_email_configured && (
                            <p style={{ margin: 0 }}>
                                <strong>Variabile <code>ADMIN_EMAIL</code> non impostata sul server:</strong> configurala nelle variabili ambiente per garantire il recupero tramite codice email.
                            </p>
                        )}
                    </div>
                </div>
            )}

            {/* Feedback message */}
            {message && (
                <div
                    style={{
                        padding: '0.85rem 1rem',
                        borderRadius: '10px',
                        marginBottom: '1.25rem',
                        fontSize: '0.9rem',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '0.75rem',
                        backgroundColor:
                            message.type === 'error'
                                ? '#FEE2E2'
                                : message.type === 'warning'
                                  ? '#FEF3C7'
                                  : '#ECFDF5',
                        color:
                            message.type === 'error'
                                ? '#991B1B'
                                : message.type === 'warning'
                                  ? '#92400E'
                                  : '#065F46',
                        border:
                            message.type === 'error'
                                ? '1px solid #FECACA'
                                : message.type === 'warning'
                                  ? '1px solid #FDE68A'
                                  : '1px solid #A7F3D0',
                    }}
                >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        {message.type === 'success' ? <CheckCircle2 size={18} /> : <AlertTriangle size={18} />}
                        <span>{message.text}</span>
                    </div>
                    <button
                        type="button"
                        onClick={() => setMessage(null)}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', padding: '2px' }}
                    >
                        <X size={16} />
                    </button>
                </div>
            )}

            {loading && !overview ? (
                <div style={{ ...cardStyle, textAlign: 'center', padding: '3rem' }}>
                    <Loader2 size={28} className="spin" style={{ color: 'var(--color-primary)' }} />
                    <p style={{ marginTop: '0.75rem', color: 'var(--color-text-muted)' }}>Caricamento dati di sicurezza...</p>
                </div>
            ) : (
                <>
                    {/* 1. Registra nuova Passkey + Lista Passkey */}
                    <section style={cardStyle}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
                            <h3 style={{ margin: 0, fontSize: '1.1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--color-primary-dark)' }}>
                                <Fingerprint size={20} style={{ color: 'var(--color-primary)' }} />
                                Passkey WebAuthn ({passkeys.length})
                            </h3>
                            {policy && (
                                <span style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                                    Dominio RP: <code>{policy.rp_id}</code>
                                </span>
                            )}
                        </div>

                        <form
                            onSubmit={handleRegisterPasskey}
                            style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                gap: '0.75rem',
                                marginBottom: '1.25rem',
                                padding: '1rem',
                                backgroundColor: '#FAF7F7',
                                borderRadius: '10px',
                                border: '1px solid var(--color-border)',
                            }}
                        >
                            <input
                                type="text"
                                value={deviceName}
                                onChange={(e) => setDeviceName(e.target.value)}
                                placeholder="Nome dispositivo (es. iPhone Sebastiano, MacBook)"
                                maxLength={80}
                                style={{
                                    flex: '1 1 240px',
                                    padding: '0.65rem 0.85rem',
                                    borderRadius: '8px',
                                    border: '1px solid var(--color-border)',
                                    backgroundColor: 'white',
                                }}
                                disabled={busyAction === 'register_passkey'}
                            />
                            <button
                                type="submit"
                                className="btn btn-primary"
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.5rem',
                                    padding: '0.65rem 1.15rem',
                                    whiteSpace: 'nowrap',
                                }}
                                disabled={busyAction === 'register_passkey' || !webauthnSupported}
                            >
                                {busyAction === 'register_passkey' ? (
                                    <Loader2 size={16} className="spin" />
                                ) : (
                                    <Plus size={16} />
                                )}
                                Registra nuova Passkey
                            </button>
                        </form>

                        {passkeys.length === 0 ? (
                            <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: '0.9rem' }}>
                                Nessuna Passkey registrata. Registra almeno una Passkey per proteggere l&apos;accesso amministratore.
                            </p>
                        ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                                {passkeys.map((pk) => (
                                    <div
                                        key={pk.id}
                                        style={{
                                            display: 'flex',
                                            justifyContent: 'space-between',
                                            alignItems: 'center',
                                            flexWrap: 'wrap',
                                            gap: '0.75rem',
                                            padding: '0.9rem 1rem',
                                            borderRadius: '10px',
                                            border: '1px solid var(--color-border)',
                                            backgroundColor: '#FFFFFF',
                                        }}
                                    >
                                        <div>
                                            <div style={{ fontWeight: '700', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                                                <span>{pk.device_name}</span>
                                                <span style={{ fontSize: '0.75rem', fontWeight: '600', padding: '2px 8px', borderRadius: '999px', backgroundColor: '#F3E8E8', color: 'var(--color-primary)' }}>
                                                    {pk.admin_email}
                                                </span>
                                                {pk.backed_up && (
                                                    <span style={{ fontSize: '0.72rem', fontWeight: '600', padding: '2px 7px', borderRadius: '999px', backgroundColor: '#ECFDF5', color: '#065F46' }}>
                                                        Sincronizzata
                                                    </span>
                                                )}
                                            </div>
                                            <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.25rem' }}>
                                                Creata: {formatDateTimeItalian(pk.created_at)}
                                                {' · '}
                                                Ultimo uso: {pk.last_used_at ? formatDateTimeItalian(pk.last_used_at) : 'Mai usata'}
                                                {Array.isArray(pk.transports) && pk.transports.length > 0 && (
                                                    <> · Trasporti: {pk.transports.join(', ')}</>
                                                )}
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            className="btn btn-outline"
                                            onClick={() => setConfirmModal({ kind: 'revoke_passkey', target: pk })}
                                            style={{
                                                color: '#DC2626',
                                                borderColor: '#FCA5A5',
                                                padding: '0.45rem 0.85rem',
                                                fontSize: '0.85rem',
                                                display: 'flex',
                                                alignItems: 'center',
                                                gap: '0.35rem',
                                            }}
                                            disabled={busyAction.startsWith('revoke_passkey:')}
                                        >
                                            <Trash2 size={15} />
                                            Revoca
                                        </button>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>

                    {/* 2. Amministratori & Invito nuovo admin */}
                    <section style={cardStyle}>
                        <h3 style={{ margin: '0 0 1rem 0', fontSize: '1.1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--color-primary-dark)' }}>
                            <Users size={20} style={{ color: 'var(--color-primary)' }} />
                            Amministratori ({admins.length})
                        </h3>

                        <form
                            onSubmit={handleInviteAdmin}
                            style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                gap: '0.75rem',
                                marginBottom: '1.25rem',
                                padding: '1rem',
                                backgroundColor: '#FAF7F7',
                                borderRadius: '10px',
                                border: '1px solid var(--color-border)',
                            }}
                        >
                            <input
                                type="email"
                                value={inviteEmail}
                                onChange={(e) => setInviteEmail(e.target.value)}
                                placeholder="Email nuovo amministratore"
                                style={{
                                    flex: '1 1 220px',
                                    padding: '0.65rem 0.85rem',
                                    borderRadius: '8px',
                                    border: '1px solid var(--color-border)',
                                    backgroundColor: 'white',
                                }}
                                disabled={busyAction === 'invite_admin'}
                                required
                            />
                            <input
                                type="text"
                                value={inviteDisplayName}
                                onChange={(e) => setInviteDisplayName(e.target.value)}
                                placeholder="Nome (opzionale)"
                                maxLength={80}
                                style={{
                                    flex: '1 1 160px',
                                    padding: '0.65rem 0.85rem',
                                    borderRadius: '8px',
                                    border: '1px solid var(--color-border)',
                                    backgroundColor: 'white',
                                }}
                                disabled={busyAction === 'invite_admin'}
                            />
                            <button
                                type="submit"
                                className="btn btn-primary"
                                style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', padding: '0.65rem 1.1rem' }}
                                disabled={busyAction === 'invite_admin'}
                            >
                                {busyAction === 'invite_admin' ? (
                                    <Loader2 size={16} className="spin" />
                                ) : (
                                    <UserPlus size={16} />
                                )}
                                Invita via Email
                            </button>
                        </form>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                            {admins.map((adm) => {
                                const isSelf = currentUser?.id === adm.id;
                                return (
                                    <div
                                        key={adm.id}
                                        style={{
                                            display: 'flex',
                                            justifyContent: 'space-between',
                                            alignItems: 'center',
                                            flexWrap: 'wrap',
                                            gap: '0.75rem',
                                            padding: '0.85rem 1rem',
                                            borderRadius: '10px',
                                            border: '1px solid var(--color-border)',
                                            opacity: adm.status === 'disabled' ? 0.65 : 1,
                                        }}
                                    >
                                        <div>
                                            <div style={{ fontWeight: '700', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                                                <span>{adm.email}</span>
                                                {adm.display_name && (
                                                    <span style={{ fontWeight: '500', color: 'var(--color-text-muted)', fontSize: '0.88rem' }}>
                                                        ({adm.display_name})
                                                    </span>
                                                )}
                                                <span style={{ fontSize: '0.72rem', fontWeight: '700', textTransform: 'uppercase', padding: '2px 7px', borderRadius: '999px', backgroundColor: adm.role === 'owner' ? '#FEF3C7' : '#F3F4F6', color: adm.role === 'owner' ? '#92400E' : '#374151' }}>
                                                    {adm.role}
                                                </span>
                                                <span
                                                    style={{
                                                        fontSize: '0.72rem',
                                                        fontWeight: '700',
                                                        padding: '2px 7px',
                                                        borderRadius: '999px',
                                                        backgroundColor:
                                                            adm.status === 'active'
                                                                ? '#ECFDF5'
                                                                : adm.status === 'invited'
                                                                  ? '#EFF6FF'
                                                                  : '#FEE2E2',
                                                        color:
                                                            adm.status === 'active'
                                                                ? '#065F46'
                                                                : adm.status === 'invited'
                                                                  ? '#1D4ED8'
                                                                  : '#991B1B',
                                                    }}
                                                >
                                                    {adm.status === 'active'
                                                        ? 'Attivo'
                                                        : adm.status === 'invited'
                                                          ? 'Invitato'
                                                          : 'Disabilitato'}
                                                </span>
                                                {isSelf && (
                                                    <span style={{ fontSize: '0.72rem', color: 'var(--color-primary)', fontWeight: '700' }}>
                                                        (Tu)
                                                    </span>
                                                )}
                                            </div>
                                            <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.25rem' }}>
                                                Passkey attive: {adm.active_passkeys_count ?? 0}
                                                {' · '}
                                                Sessioni attive: {adm.active_sessions_count ?? 0}
                                                {' · '}
                                                Ultimo accesso: {adm.last_login_at ? formatDateTimeItalian(adm.last_login_at) : 'Mai'}
                                            </div>
                                        </div>

                                        {!isSelf && adm.status !== 'disabled' && (
                                            <button
                                                type="button"
                                                className="btn btn-outline"
                                                onClick={() => setConfirmModal({ kind: 'disable_admin', target: adm })}
                                                style={{
                                                    color: '#DC2626',
                                                    borderColor: '#FCA5A5',
                                                    padding: '0.45rem 0.85rem',
                                                    fontSize: '0.83rem',
                                                    display: 'flex',
                                                    alignItems: 'center',
                                                    gap: '0.35rem',
                                                }}
                                            >
                                                <UserX size={15} />
                                                Disabilita
                                            </button>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </section>

                    {/* 3. Sessioni Attive */}
                    <section style={cardStyle}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
                            <h3 style={{ margin: 0, fontSize: '1.1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--color-primary-dark)' }}>
                                <MonitorSmartphone size={20} style={{ color: 'var(--color-primary)' }} />
                                Sessioni Attive ({sessions.length})
                            </h3>
                            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                                {sessions.length > 1 && (
                                    <button
                                        type="button"
                                        className="btn btn-outline"
                                        onClick={() => setConfirmModal({ kind: 'revoke_other_sessions', target: null })}
                                        style={{ padding: '0.45rem 0.85rem', fontSize: '0.83rem' }}
                                    >
                                        Disconnetti altri dispositivi
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="btn btn-outline"
                                    onClick={() => setConfirmModal({ kind: 'revoke_all_sessions', target: null })}
                                    style={{ color: '#DC2626', borderColor: '#FCA5A5', padding: '0.45rem 0.85rem', fontSize: '0.83rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}
                                >
                                    <LogOut size={15} />
                                    Revoca tutte
                                </button>
                            </div>
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                            {sessions.map((s) => (
                                <div
                                    key={s.id}
                                    style={{
                                        display: 'flex',
                                        justifyContent: 'space-between',
                                        alignItems: 'center',
                                        flexWrap: 'wrap',
                                        gap: '0.75rem',
                                        padding: '0.85rem 1rem',
                                        borderRadius: '10px',
                                        border: s.is_current
                                            ? '1.5px solid var(--color-primary)'
                                            : '1px solid var(--color-border)',
                                        backgroundColor: s.is_current ? '#FDF7F7' : 'white',
                                    }}
                                >
                                    <div style={{ minWidth: 0, flex: '1 1 300px' }}>
                                        <div style={{ fontWeight: '700', color: 'var(--color-primary-dark)', display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                                            <span>{s.admin_email}</span>
                                            <span style={{ fontSize: '0.72rem', padding: '2px 7px', borderRadius: '999px', backgroundColor: '#F3F4F6', color: '#374151' }}>
                                                {METHOD_LABELS[s.auth_method] || s.auth_method}
                                            </span>
                                            {s.is_current && (
                                                <span style={{ fontSize: '0.72rem', fontWeight: '700', padding: '2px 7px', borderRadius: '999px', backgroundColor: 'var(--color-primary)', color: 'white' }}>
                                                    Sessione corrente
                                                </span>
                                            )}
                                        </div>
                                        <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.25rem' }}>
                                            IP: {s.ip_address || 'n/d'}
                                            {' · '}
                                            Ultima attività: {formatDateTimeItalian(s.last_seen_at)}
                                            {' · '}
                                            Scadenza: {formatDateTimeItalian(s.expires_at)}
                                        </div>
                                        {s.user_agent && (
                                            <div style={{ fontSize: '0.74rem', color: '#888', marginTop: '0.2rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                                {s.user_agent}
                                            </div>
                                        )}
                                    </div>
                                    <button
                                        type="button"
                                        className="btn btn-outline"
                                        onClick={() => setConfirmModal({ kind: 'revoke_session', target: s })}
                                        style={{
                                            color: '#DC2626',
                                            borderColor: '#FCA5A5',
                                            padding: '0.45rem 0.85rem',
                                            fontSize: '0.83rem',
                                        }}
                                    >
                                        Revoca
                                    </button>
                                </div>
                            ))}
                        </div>
                    </section>

                    {/* 4. Registro Audit Accessi */}
                    <section style={cardStyle}>
                        <h3 style={{ margin: '0 0 1rem 0', fontSize: '1.1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--color-primary-dark)' }}>
                            <History size={20} style={{ color: 'var(--color-primary)' }} />
                            Registro Audit Accessi (ultimi {audit.length})
                        </h3>

                        {audit.length === 0 ? (
                            <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: '0.9rem' }}>
                                Nessun evento registrato.
                            </p>
                        ) : (
                            <div style={{ overflowX: 'auto' }}>
                                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
                                    <thead>
                                        <tr style={{ borderBottom: '1px solid var(--color-border)', textAlign: 'left', color: 'var(--color-text-muted)' }}>
                                            <th style={{ padding: '0.6rem 0.5rem' }}>Data</th>
                                            <th style={{ padding: '0.6rem 0.5rem' }}>Evento</th>
                                            <th style={{ padding: '0.6rem 0.5rem' }}>Esito</th>
                                            <th style={{ padding: '0.6rem 0.5rem' }}>Email</th>
                                            <th style={{ padding: '0.6rem 0.5rem' }}>IP</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {audit.map((ev) => (
                                            <tr key={ev.id} style={{ borderBottom: '1px solid #F3F0F0' }}>
                                                <td style={{ padding: '0.55rem 0.5rem', whiteSpace: 'nowrap', color: 'var(--color-text-muted)' }}>
                                                    {formatDateTimeItalian(ev.created_at)}
                                                </td>
                                                <td style={{ padding: '0.55rem 0.5rem', fontWeight: '600' }}>
                                                    {EVENT_LABELS[ev.event_type] || ev.event_type}
                                                </td>
                                                <td style={{ padding: '0.55rem 0.5rem' }}>
                                                    <span
                                                        style={{
                                                            fontSize: '0.75rem',
                                                            fontWeight: '700',
                                                            padding: '2px 7px',
                                                            borderRadius: '999px',
                                                            backgroundColor: ev.success ? '#ECFDF5' : '#FEE2E2',
                                                            color: ev.success ? '#065F46' : '#991B1B',
                                                        }}
                                                    >
                                                        {ev.success ? 'OK' : 'Negato'}
                                                    </span>
                                                </td>
                                                <td style={{ padding: '0.55rem 0.5rem' }}>{ev.actor_email || '—'}</td>
                                                <td style={{ padding: '0.55rem 0.5rem', fontFamily: 'monospace', fontSize: '0.8rem' }}>
                                                    {ev.ip_address || '—'}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </section>
                </>
            )}

            {/* Modale di conferma */}
            {confirmModal && (
                <div
                    onClick={() => setConfirmModal(null)}
                    style={{
                        position: 'fixed',
                        inset: 0,
                        backgroundColor: 'rgba(0,0,0,0.55)',
                        backdropFilter: 'blur(3px)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        zIndex: 6500,
                        padding: '1rem',
                    }}
                >
                    <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            backgroundColor: 'white',
                            borderRadius: '16px',
                            maxWidth: '430px',
                            width: '100%',
                            padding: '1.5rem',
                            boxShadow: 'var(--shadow-xl)',
                        }}
                    >
                        <h3 style={{ margin: '0 0 0.5rem 0', color: 'var(--color-primary-dark)' }}>
                            Conferma operazione di sicurezza
                        </h3>
                        <p style={{ margin: '0 0 1.25rem 0', fontSize: '0.92rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
                            {confirmModal.kind === 'revoke_passkey' &&
                                `Vuoi revocare la Passkey "${confirmModal.target?.device_name}"? Non potrà più essere usata per accedere.`}
                            {confirmModal.kind === 'revoke_session' &&
                                `Vuoi revocare questa sessione${confirmModal.target?.is_current ? ' (verrai disconnesso subito)' : ''}?`}
                            {confirmModal.kind === 'revoke_other_sessions' &&
                                'Vuoi disconnettere tutte le altre sessioni attive mantenendo aperta solo questa?'}
                            {confirmModal.kind === 'revoke_all_sessions' &&
                                'Vuoi revocare tutte le sessioni attive, inclusa quella attuale? Dovrai rieffettuare il login.'}
                            {confirmModal.kind === 'disable_admin' &&
                                `Vuoi disabilitare l'amministratore ${confirmModal.target?.email}? Tutte le sue passkey e sessioni saranno revocate immediatamente.`}
                        </p>
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                            <button
                                type="button"
                                className="btn btn-outline"
                                onClick={() => setConfirmModal(null)}
                            >
                                Annulla
                            </button>
                            <button
                                type="button"
                                className="btn btn-primary"
                                onClick={executeConfirmedAction}
                                style={{ backgroundColor: '#DC2626', borderColor: '#DC2626' }}
                            >
                                Conferma
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default SecurityManager;
