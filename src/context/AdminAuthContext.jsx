import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api, setCsrfToken } from '../services/api';

const AdminAuthContext = createContext({
    loading: true,
    authenticated: false,
    isFullAdmin: false,
    requiresPasskeySetup: false,
    scope: null,
    user: null,
    session: null,
    userPasskeysCount: 0,
    refreshSession: async () => null,
    applyAuthResult: () => {},
    logout: async () => {},
});

export const AdminAuthProvider = ({ children }) => {
    const [state, setState] = useState({
        loading: true,
        authenticated: false,
        scope: null,
        user: null,
        session: null,
        userPasskeysCount: 0,
    });

    const refreshSession = useCallback(async ({ checkMethods = false } = {}) => {
        try {
            const data = await api.getAuthSession({ checkMethods });
            if (data?.authenticated) {
                setState({
                    loading: false,
                    authenticated: true,
                    scope: data.scope || 'full',
                    user: data.user || null,
                    session: data.session || null,
                    userPasskeysCount: data.user_passkeys_count ?? 0,
                });
            } else {
                setState({
                    loading: false,
                    authenticated: false,
                    scope: null,
                    user: null,
                    session: null,
                    userPasskeysCount: 0,
                });
            }
            return data;
        } catch {
            setState((prev) => ({
                ...prev,
                loading: false,
                authenticated: false,
                scope: null,
                user: null,
                session: null,
            }));
            return null;
        }
    }, []);

    useEffect(() => {
        let cancelled = false;
        api.getAuthSession()
            .then((data) => {
                if (cancelled) return;
                if (data?.authenticated) {
                    setState({
                        loading: false,
                        authenticated: true,
                        scope: data.scope || 'full',
                        user: data.user || null,
                        session: data.session || null,
                        userPasskeysCount: data.user_passkeys_count ?? 0,
                    });
                } else {
                    setState({
                        loading: false,
                        authenticated: false,
                        scope: null,
                        user: null,
                        session: null,
                        userPasskeysCount: 0,
                    });
                }
            })
            .catch(() => {
                if (cancelled) return;
                setState((prev) => ({
                    ...prev,
                    loading: false,
                    authenticated: false,
                    scope: null,
                    user: null,
                    session: null,
                }));
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const applyAuthResult = useCallback((result) => {
        if (!result) return;
        if (result.csrf_token) {
            setCsrfToken(result.csrf_token);
        }
        setState({
            loading: false,
            authenticated: true,
            scope: result.scope || (result.requires_passkey_setup ? 'passkey_setup' : 'full'),
            user: result.user || null,
            session: result.session || null,
            userPasskeysCount: result.user_passkeys_count ?? 0,
        });
    }, []);

    const logout = useCallback(async () => {
        try {
            await api.logout();
        } finally {
            setCsrfToken(null);
            setState({
                loading: false,
                authenticated: false,
                scope: null,
                user: null,
                session: null,
                userPasskeysCount: 0,
            });
        }
    }, []);

    const value = {
        ...state,
        isFullAdmin: Boolean(state.authenticated && state.scope === 'full'),
        requiresPasskeySetup: Boolean(state.authenticated && state.scope === 'passkey_setup'),
        refreshSession,
        applyAuthResult,
        logout,
    };

    return (
        <AdminAuthContext.Provider value={value}>
            {children}
        </AdminAuthContext.Provider>
    );
};

// eslint-disable-next-line react-refresh/only-export-components
export const useAdminAuth = () => useContext(AdminAuthContext);
