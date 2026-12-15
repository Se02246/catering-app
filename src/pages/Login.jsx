import React, { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
    browserSupportsWebAuthn,
    startAuthentication,
    startRegistration,
} from '@simplewebauthn/browser';
import {
    ArrowLeft,
    CheckCircle2,
    Fingerprint,
    KeyRound,
    Loader2,
    Mail,
    ShieldAlert,
    ShieldCheck,
} from 'lucide-react';
import { api } from '../services/api';
import { useAdminAuth } from '../context/AdminAuthContext';

function resolveSafeRedirect(search) {
    try {
        const params = new URLSearchParams(search);
        const redirect = params.get('redirect');
        if (redirect && redirect.startsWith('/') && !redirect.startsWith('//')) {
            return redirect;
        }
    } catch {
        // Fallback standard
    }
    return '/admin';
}

function mapWebAuthnClientError(err) {
    const name = err?.name || '';
    if (name === 'NotAllowedError') {
        return 'Operazione annullata o scaduta sul dispositivo. Riprova quando sei pronto.';
    }
    if (name === 'InvalidStateError') {
        return 'Questa Passkey risulta già registrata su questo dispositivo.';
    }
    if (name === 'NotSupportedError') {
        return 'Questo browser o dispositivo non supporta le Passkey.';
    }
    return err?.message || 'Errore durante l\'operazione Passkey.';
}

const Login = () => {
    const navigate = useNavigate();
    const location = useLocation();
    const { applyAuthResult, refreshSession, logout } = useAdminAuth();

    const redirectTarget = resolveSafeRedirect(location.search);
    const webauthnSupported = typeof window !== 'undefined' && browserSupportsWebAuthn();

    const [checkingSession, setCheckingSession] = useState(true);
    const [mode, setMode] = useState('passkey'); // 'passkey' | 'email' | 'setup_passkey'
    const [legacyLoginEnabled, setLegacyLoginEnabled] = useState(false);
    const [showLegacyForm, setShowLegacyForm] = useState(false);
    const [schemaReady, setSchemaReady] = useState(true);

    // Email code flow
    const [email, setEmail] = useState('');
    const [codeRequested, setCodeRequested] = useState(false);
    const [code, setCode] = useState('');
    const [infoMessage, setInfoMessage] = useState('');

    // Passkey setup flow (dopo verifica codice email)
    const [setupUserEmail, setSetupUserEmail] = useState('');
    const [deviceName, setDeviceName] = useState('');

    // Legacy transition flow
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');

    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        let cancelled = false;
        async function init() {
            setCheckingSession(true);
            try {
                const data = await refreshSession({ checkMethods: true });
                if (cancelled) return;
                if (data?.authenticated) {
                    if (data.scope === 'passkey_setup') {
                        setSetupUserEmail(data.user?.email || '');
                        setMode('setup_passkey');
                    } else {
                        navigate(redirectTarget, { replace: true });
                        return;
                    }
                } else if (data) {
                    setLegacyLoginEnabled(Boolean(data.legacy_login_enabled));
                    setSchemaReady(data.schema_ready !== false);
                }
            } finally {
                if (!cancelled) setCheckingSession(false);
            }
        }
        init();
        return () => {
            cancelled = true;
        };
    }, [navigate, redirectTarget, refreshSession]);

    const handlePasskeyLogin = async () => {
        setError('');
        setInfoMessage('');
        if (!webauthnSupported) {
            setError('Questo browser non supporta le Passkey. Usa un browser aggiornato oppure il codice email.');
            return;
        }
        setIsLoading(true);
        try {
            const { challenge_id, options } = await api.getPasskeyLoginOptions();
            const assertion = await startAuthentication({ optionsJSON: options });
            const res = await api.verifyPasskeyLogin(challenge_id, assertion);
            applyAuthResult(res);
            navigate(redirectTarget, { replace: true });
        } catch (err) {
            setError(mapWebAuthnClientError(err));
        } finally {
            setIsLoading(false);
        }
    };

    const handleRequestEmailCode = async (e) => {
        e.preventDefault();
        setError('');
        setInfoMessage('');
        setIsLoading(true);
        try {
            const res = await api.requestEmailCode(email.trim());
            setCodeRequested(true);
            setInfoMessage(
                res?.message ||
                    "Se l'indirizzo email è autorizzato, riceverai un codice monouso a 6 cifre entro pochi istanti."
            );
        } catch (err) {
            setError(err.message || 'Impossibile inviare il codice.');
        } finally {
            setIsLoading(false);
        }
    };

    const handleVerifyEmailCode = async (e) => {
        e.preventDefault();
        setError('');
        setInfoMessage('');
        setIsLoading(true);
        try {
            const res = await api.verifyEmailCode(email.trim(), code.trim());
            applyAuthResult(res);
            if (res.requires_passkey_setup) {
                setSetupUserEmail(res.user?.email || email.trim());
                setMode('setup_passkey');
                setInfoMessage(
                    'Codice verificato. Registra ora una Passkey su questo dispositivo per completare l\'accesso.'
                );
            } else {
                navigate(redirectTarget, { replace: true });
            }
        } catch (err) {
            setError(err.message || 'Codice non valido o scaduto.');
        } finally {
            setIsLoading(false);
        }
    };

    const handleCompletePasskeySetup = async (e) => {
        e.preventDefault();
        setError('');
        setInfoMessage('');
        if (!webauthnSupported) {
            setError('Il browser corrente non supporta WebAuthn/Passkey. Apri questa pagina da un browser moderno (Chrome, Safari, Edge o Firefox).');
            return;
        }
        setIsLoading(true);
        try {
            const { challenge_id, options } = await api.getPasskeyRegisterOptions();
            const attestation = await startRegistration({ optionsJSON: options });
            const res = await api.verifyPasskeyRegister(challenge_id, attestation, deviceName.trim());
            applyAuthResult(res);
            navigate(redirectTarget, { replace: true });
        } catch (err) {
            setError(mapWebAuthnClientError(err));
        } finally {
            setIsLoading(false);
        }
    };

    const handleLegacyLogin = async (e) => {
        e.preventDefault();
        setError('');
        setInfoMessage('');
        setIsLoading(true);
        try {
            const res = await api.login(username, password);
            if (res.success) {
                applyAuthResult(res);
                navigate('/admin?tab=security', { replace: true });
            } else {
                setError('Credenziali non valide');
            }
        } catch (err) {
            setError(err.message || 'Errore durante il login');
        } finally {
            setIsLoading(false);
        }
    };

    const handleCancelSetup = async () => {
        setIsLoading(true);
        try {
            await logout();
            setMode('passkey');
            setCode('');
            setCodeRequested(false);
            setInfoMessage('');
            setError('');
        } finally {
            setIsLoading(false);
        }
    };

    if (checkingSession) {
        return (
            <div className="container" style={{ maxWidth: '440px', marginTop: '5rem', textAlign: 'center' }}>
                <div style={{ padding: '2.5rem', backgroundColor: 'white', borderRadius: '14px', boxShadow: 'var(--shadow-md)' }}>
                    <Loader2 size={28} className="spin" style={{ color: 'var(--color-primary)', marginBottom: '0.75rem' }} />
                    <p style={{ margin: 0, color: 'var(--color-text-muted)' }}>Verifica sessione in corso...</p>
                </div>
            </div>
        );
    }

    return (
        <div className="container" style={{ maxWidth: '460px', marginTop: '4rem', marginBottom: '3rem', position: 'relative' }}>
            <button
                type="button"
                onClick={() => navigate('/')}
                className="btn btn-outline"
                style={{
                    position: 'absolute',
                    top: '-3rem',
                    left: '0',
                    padding: '0.5rem 1rem',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.5rem',
                    border: 'none',
                    color: 'var(--color-primary-dark)',
                }}
            >
                <ArrowLeft size={18} />
                Torna alla Home
            </button>

            <div
                style={{
                    padding: '2rem',
                    backgroundColor: 'white',
                    borderRadius: '14px',
                    boxShadow: 'var(--shadow-md)',
                    border: '1px solid var(--color-border)',
                }}
            >
                <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
                    <div
                        style={{
                            width: '52px',
                            height: '52px',
                            borderRadius: '14px',
                            backgroundColor: 'rgba(155, 57, 61, 0.1)',
                            color: 'var(--color-primary)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            marginBottom: '0.75rem',
                        }}
                    >
                        {mode === 'setup_passkey' ? <ShieldCheck size={26} /> : <Fingerprint size={26} />}
                    </div>
                    <h1 style={{ margin: '0 0 0.35rem 0', fontSize: '1.55rem', color: 'var(--color-primary-dark)' }}>
                        {mode === 'setup_passkey' ? 'Configura la tua Passkey' : 'Accesso Amministratore'}
                    </h1>
                    <p style={{ margin: 0, fontSize: '0.9rem', color: 'var(--color-text-muted)' }}>
                        {mode === 'setup_passkey'
                            ? `Account verificato: ${setupUserEmail}`
                            : 'Muse Catering — Accesso sicuro con Passkey o codice email'}
                    </p>
                </div>

                {!schemaReady && (
                    <div
                        style={{
                            padding: '0.85rem',
                            backgroundColor: '#FEF3C7',
                            color: '#92400E',
                            borderRadius: '8px',
                            marginBottom: '1rem',
                            fontSize: '0.85rem',
                            display: 'flex',
                            gap: '0.5rem',
                            alignItems: 'flex-start',
                        }}
                    >
                        <ShieldAlert size={18} style={{ flexShrink: 0, marginTop: '2px' }} />
                        <span>
                            Schema database di autenticazione non ancora applicato. Esegui{' '}
                            <code>migrations/admin_auth.sql</code> prima del primo accesso.
                        </span>
                    </div>
                )}

                {error && (
                    <div
                        role="alert"
                        style={{
                            padding: '0.8rem 0.9rem',
                            backgroundColor: '#FEE2E2',
                            color: '#991B1B',
                            borderRadius: '8px',
                            marginBottom: '1rem',
                            fontSize: '0.88rem',
                            lineHeight: '1.45',
                        }}
                    >
                        {error}
                    </div>
                )}

                {infoMessage && (
                    <div
                        style={{
                            padding: '0.8rem 0.9rem',
                            backgroundColor: '#ECFDF5',
                            color: '#065F46',
                            border: '1px solid #A7F3D0',
                            borderRadius: '8px',
                            marginBottom: '1rem',
                            fontSize: '0.88rem',
                            lineHeight: '1.45',
                            display: 'flex',
                            gap: '0.5rem',
                            alignItems: 'flex-start',
                        }}
                    >
                        <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: '2px' }} />
                        <span>{infoMessage}</span>
                    </div>
                )}

                {mode === 'setup_passkey' ? (
                    <form onSubmit={handleCompletePasskeySetup}>
                        <p style={{ fontSize: '0.9rem', color: '#444', lineHeight: '1.55', marginTop: 0 }}>
                            Per proteggere il pannello e completare l&apos;accesso, registra una Passkey su questo dispositivo
                            (Face ID, Touch ID, Windows Hello o smartphone via QR). Questa sessione temporanea dura 15 minuti.
                        </p>

                        <div style={{ marginBottom: '1.25rem' }}>
                            <label style={{ display: 'block', marginBottom: '0.45rem', fontWeight: '600', fontSize: '0.9rem' }}>
                                Nome dispositivo (opzionale)
                            </label>
                            <input
                                type="text"
                                value={deviceName}
                                onChange={(e) => setDeviceName(e.target.value)}
                                placeholder="es. iPhone di Sebastiano, MacBook Ufficio"
                                maxLength={80}
                                style={{
                                    width: '100%',
                                    padding: '0.75rem',
                                    borderRadius: '8px',
                                    border: '1px solid var(--color-border)',
                                }}
                                disabled={isLoading}
                            />
                        </div>

                        <button
                            type="submit"
                            className="btn btn-primary"
                            style={{
                                width: '100%',
                                padding: '0.85rem',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                gap: '0.55rem',
                                fontWeight: '700',
                            }}
                            disabled={isLoading || !webauthnSupported}
                        >
                            {isLoading ? <Loader2 size={18} className="spin" /> : <Fingerprint size={18} />}
                            {isLoading ? 'Registrazione in corso...' : 'Registra Passkey e Accedi'}
                        </button>

                        <button
                            type="button"
                            onClick={handleCancelSetup}
                            className="btn btn-outline"
                            style={{ width: '100%', marginTop: '0.75rem', padding: '0.65rem' }}
                            disabled={isLoading}
                        >
                            Annulla e disconnetti
                        </button>
                    </form>
                ) : (
                    <>
                        {/* Selettore metodo principale */}
                        <div
                            style={{
                                display: 'grid',
                                gridTemplateColumns: '1fr 1fr',
                                gap: '0.5rem',
                                padding: '0.3rem',
                                backgroundColor: '#F5F0F0',
                                borderRadius: '10px',
                                marginBottom: '1.35rem',
                            }}
                        >
                            <button
                                type="button"
                                onClick={() => {
                                    setMode('passkey');
                                    setError('');
                                    setInfoMessage('');
                                }}
                                style={{
                                    padding: '0.6rem 0.75rem',
                                    borderRadius: '8px',
                                    border: 'none',
                                    cursor: 'pointer',
                                    fontWeight: mode === 'passkey' ? '700' : '500',
                                    backgroundColor: mode === 'passkey' ? 'white' : 'transparent',
                                    color: mode === 'passkey' ? 'var(--color-primary-dark)' : '#666',
                                    boxShadow: mode === 'passkey' ? 'var(--shadow-sm)' : 'none',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    gap: '0.45rem',
                                    fontSize: '0.9rem',
                                }}
                            >
                                <Fingerprint size={16} />
                                Passkey
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    setMode('email');
                                    setError('');
                                }}
                                style={{
                                    padding: '0.6rem 0.75rem',
                                    borderRadius: '8px',
                                    border: 'none',
                                    cursor: 'pointer',
                                    fontWeight: mode === 'email' ? '700' : '500',
                                    backgroundColor: mode === 'email' ? 'white' : 'transparent',
                                    color: mode === 'email' ? 'var(--color-primary-dark)' : '#666',
                                    boxShadow: mode === 'email' ? 'var(--shadow-sm)' : 'none',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    gap: '0.45rem',
                                    fontSize: '0.9rem',
                                }}
                            >
                                <Mail size={16} />
                                Codice Email
                            </button>
                        </div>

                        {mode === 'passkey' ? (
                            <div>
                                <p style={{ margin: '0 0 1.25rem 0', fontSize: '0.9rem', color: 'var(--color-text-muted)', lineHeight: '1.5', textAlign: 'center' }}>
                                    Usa la Passkey salvata sul tuo smartphone, computer o gestore password senza digitare credenziali.
                                </p>
                                <button
                                    type="button"
                                    onClick={handlePasskeyLogin}
                                    className="btn btn-primary"
                                    style={{
                                        width: '100%',
                                        padding: '0.9rem',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        gap: '0.6rem',
                                        fontWeight: '700',
                                        fontSize: '1rem',
                                    }}
                                    disabled={isLoading || !webauthnSupported}
                                >
                                    {isLoading ? <Loader2 size={18} className="spin" /> : <Fingerprint size={20} />}
                                    {isLoading ? 'Verifica in corso...' : 'Accedi con Passkey'}
                                </button>
                                {!webauthnSupported && (
                                    <p style={{ marginTop: '0.75rem', fontSize: '0.82rem', color: '#B45309', textAlign: 'center' }}>
                                        WebAuthn non supportato su questo browser.
                                    </p>
                                )}
                                <p style={{ margin: '1rem 0 0 0', fontSize: '0.82rem', color: 'var(--color-text-muted)', textAlign: 'center' }}>
                                    Primo accesso, invito o dispositivo perso? Usa la scheda <strong>Codice Email</strong>.
                                </p>
                            </div>
                        ) : (
                            <div>
                                {!codeRequested ? (
                                    <form onSubmit={handleRequestEmailCode}>
                                        <p style={{ margin: '0 0 1rem 0', fontSize: '0.88rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
                                            Inserisci la tua email amministratore per ricevere un codice monouso a 6 cifre (valido 10 minuti) e configurare una Passkey.
                                        </p>
                                        <div style={{ marginBottom: '1.25rem' }}>
                                            <label style={{ display: 'block', marginBottom: '0.45rem', fontWeight: '600', fontSize: '0.9rem' }}>
                                                Email amministratore
                                            </label>
                                            <input
                                                type="email"
                                                value={email}
                                                onChange={(e) => setEmail(e.target.value)}
                                                placeholder="nome@esempio.it"
                                                autoComplete="email"
                                                style={{
                                                    width: '100%',
                                                    padding: '0.75rem',
                                                    borderRadius: '8px',
                                                    border: '1px solid var(--color-border)',
                                                }}
                                                disabled={isLoading}
                                                required
                                            />
                                        </div>
                                        <button
                                            type="submit"
                                            className="btn btn-primary"
                                            style={{
                                                width: '100%',
                                                padding: '0.8rem',
                                                display: 'flex',
                                                alignItems: 'center',
                                                justifyContent: 'center',
                                                gap: '0.5rem',
                                                fontWeight: '700',
                                            }}
                                            disabled={isLoading}
                                        >
                                            {isLoading ? <Loader2 size={18} className="spin" /> : <Mail size={18} />}
                                            {isLoading ? 'Invio in corso...' : 'Invia codice monouso'}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setCodeRequested(true)}
                                            style={{
                                                width: '100%',
                                                marginTop: '0.75rem',
                                                background: 'none',
                                                border: 'none',
                                                color: 'var(--color-primary)',
                                                fontSize: '0.85rem',
                                                cursor: 'pointer',
                                                textDecoration: 'underline',
                                            }}
                                        >
                                            Ho già un codice (es. da invito email)
                                        </button>
                                    </form>
                                ) : (
                                    <form onSubmit={handleVerifyEmailCode}>
                                        <div style={{ marginBottom: '1rem' }}>
                                            <label style={{ display: 'block', marginBottom: '0.45rem', fontWeight: '600', fontSize: '0.9rem' }}>
                                                Email amministratore
                                            </label>
                                            <input
                                                type="email"
                                                value={email}
                                                onChange={(e) => setEmail(e.target.value)}
                                                autoComplete="email"
                                                style={{
                                                    width: '100%',
                                                    padding: '0.7rem',
                                                    borderRadius: '8px',
                                                    border: '1px solid var(--color-border)',
                                                }}
                                                disabled={isLoading}
                                                required
                                            />
                                        </div>
                                        <div style={{ marginBottom: '1.25rem' }}>
                                            <label style={{ display: 'block', marginBottom: '0.45rem', fontWeight: '600', fontSize: '0.9rem' }}>
                                                Codice a 6 cifre
                                            </label>
                                            <input
                                                type="text"
                                                inputMode="numeric"
                                                autoComplete="one-time-code"
                                                pattern="\d{6}"
                                                maxLength={6}
                                                value={code}
                                                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                                                placeholder="000000"
                                                style={{
                                                    width: '100%',
                                                    padding: '0.8rem',
                                                    borderRadius: '8px',
                                                    border: '1px solid var(--color-border)',
                                                    fontSize: '1.35rem',
                                                    letterSpacing: '0.45rem',
                                                    textAlign: 'center',
                                                    fontFamily: 'monospace',
                                                }}
                                                disabled={isLoading}
                                                required
                                            />
                                        </div>
                                        <button
                                            type="submit"
                                            className="btn btn-primary"
                                            style={{
                                                width: '100%',
                                                padding: '0.8rem',
                                                display: 'flex',
                                                alignItems: 'center',
                                                justifyContent: 'center',
                                                gap: '0.5rem',
                                                fontWeight: '700',
                                            }}
                                            disabled={isLoading || code.length !== 6}
                                        >
                                            {isLoading ? <Loader2 size={18} className="spin" /> : <KeyRound size={18} />}
                                            {isLoading ? 'Verifica in corso...' : 'Verifica codice'}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setCodeRequested(false);
                                                setCode('');
                                                setError('');
                                            }}
                                            style={{
                                                width: '100%',
                                                marginTop: '0.75rem',
                                                background: 'none',
                                                border: 'none',
                                                color: 'var(--color-text-muted)',
                                                fontSize: '0.85rem',
                                                cursor: 'pointer',
                                                textDecoration: 'underline',
                                            }}
                                        >
                                            Richiedi un nuovo codice
                                        </button>
                                    </form>
                                )}
                            </div>
                        )}

                        {/* Accesso legacy di transizione: visibile SOLO con 0 passkey e ADMIN_LEGACY_LOGIN != 'off' */}
                        {legacyLoginEnabled && (
                            <div style={{ marginTop: '1.5rem', paddingTop: '1.1rem', borderTop: '1px solid var(--color-border)' }}>
                                <button
                                    type="button"
                                    onClick={() => setShowLegacyForm((prev) => !prev)}
                                    style={{
                                        width: '100%',
                                        background: 'none',
                                        border: 'none',
                                        color: 'var(--color-text-muted)',
                                        fontSize: '0.83rem',
                                        cursor: 'pointer',
                                        textDecoration: 'underline',
                                    }}
                                >
                                    {showLegacyForm
                                        ? 'Nascondi accesso temporaneo con password'
                                        : 'Accesso temporaneo con password (solo transizione iniziale)'}
                                </button>

                                {showLegacyForm && (
                                    <form onSubmit={handleLegacyLogin} style={{ marginTop: '1rem' }}>
                                        <p style={{ fontSize: '0.8rem', color: '#92400E', backgroundColor: '#FEF3C7', padding: '0.6rem 0.75rem', borderRadius: '6px', margin: '0 0 0.85rem 0' }}>
                                            Questo accesso si disattiva automaticamente appena registri la prima Passkey nella sezione Sicurezza.
                                        </p>
                                        <div style={{ marginBottom: '0.85rem' }}>
                                            <label style={{ display: 'block', marginBottom: '0.35rem', fontWeight: '600', fontSize: '0.85rem' }}>
                                                Username
                                            </label>
                                            <input
                                                type="text"
                                                value={username}
                                                onChange={(e) => setUsername(e.target.value)}
                                                style={{ width: '100%', padding: '0.65rem', borderRadius: '6px', border: '1px solid var(--color-border)' }}
                                                disabled={isLoading}
                                                required
                                            />
                                        </div>
                                        <div style={{ marginBottom: '1rem' }}>
                                            <label style={{ display: 'block', marginBottom: '0.35rem', fontWeight: '600', fontSize: '0.85rem' }}>
                                                Password
                                            </label>
                                            <input
                                                type="password"
                                                value={password}
                                                onChange={(e) => setPassword(e.target.value)}
                                                style={{ width: '100%', padding: '0.65rem', borderRadius: '6px', border: '1px solid var(--color-border)' }}
                                                disabled={isLoading}
                                                required
                                            />
                                        </div>
                                        <button
                                            type="submit"
                                            className="btn btn-outline"
                                            style={{ width: '100%', padding: '0.7rem' }}
                                            disabled={isLoading}
                                        >
                                            {isLoading ? 'Accesso in corso...' : 'Accedi (transizione)'}
                                        </button>
                                    </form>
                                )}
                            </div>
                        )}
                    </>
                )}
            </div>
        </div>
    );
};

export default Login;
