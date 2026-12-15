// In production (Vercel / Coolify same-origin), use relative path /api.
// In development, use localhost:3000.
const BASE_URL = import.meta.env.VITE_API_URL || (import.meta.env.DEV ? 'http://localhost:3000' : '');
const API_URL = `${BASE_URL}/api`;

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Migrazione pulita: rimuove eventuali vecchi token statici salvati in localStorage
if (typeof window !== 'undefined' && window.localStorage) {
    try {
        window.localStorage.removeItem('token');
        window.localStorage.removeItem('username');
    } catch {
        // Ignora errori storage in contesti ristretti
    }
}

let inMemoryCsrfToken = null;

export function setCsrfToken(token) {
    inMemoryCsrfToken = typeof token === 'string' && token.trim() ? token.trim() : null;
}

export function getCsrfToken() {
    return inMemoryCsrfToken;
}

async function ensureCsrfToken() {
    if (inMemoryCsrfToken) return inMemoryCsrfToken;
    try {
        const res = await fetch(`${API_URL}/auth/session`, {
            credentials: 'include',
        });
        if (res.ok) {
            const data = await res.json().catch(() => null);
            if (data?.csrf_token) {
                setCsrfToken(data.csrf_token);
            }
        }
    } catch {
        // Ignora errore di rete durante idratazione CSRF
    }
    return inMemoryCsrfToken;
}

async function parseErrorMessage(res, fallback) {
    const payload = await res.json().catch(() => ({}));
    return payload?.error?.message || payload?.error || payload?.message || fallback;
}

async function requestJson(url, options = {}, { requireCsrf = false, fallbackError = 'Errore nella richiesta' } = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = {
        ...(options.headers || {}),
    };

    if (options.body !== undefined && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }

    if (requireCsrf && MUTATION_METHODS.has(method)) {
        const csrf = await ensureCsrfToken();
        if (csrf) {
            headers['X-CSRF-Token'] = csrf;
        }
    }

    const res = await fetch(url, {
        ...options,
        method,
        credentials: 'include',
        headers,
    });

    if (!res.ok) {
        const message = await parseErrorMessage(res, fallbackError);
        const error = new Error(message);
        error.status = res.status;
        throw error;
    }

    return res.json();
}

async function bachecaAdminRequest(path, options = {}, fallbackError = 'Errore nella richiesta Bacheca') {
    const method = String(options.method || 'GET').toUpperCase();
    return requestJson(
        `${API_URL}/bacheca/admin${path}`,
        options,
        { requireCsrf: MUTATION_METHODS.has(method), fallbackError }
    );
}

export const api = {
    // ------------------------------------------------------------------------
    // Auth & Sicurezza Admin (Passkey WebAuthn + Codice Email + Sessioni Cookie)
    // ------------------------------------------------------------------------
    getAuthSession: async ({ checkMethods = false } = {}) => {
        const suffix = checkMethods ? '?check_methods=1' : '';
        const data = await requestJson(
            `${API_URL}/auth/session${suffix}`,
            { method: 'GET' },
            { fallbackError: 'Impossibile verificare la sessione' }
        );
        if (data?.authenticated && data?.csrf_token) {
            setCsrfToken(data.csrf_token);
        } else if (!data?.authenticated) {
            setCsrfToken(null);
        }
        return data;
    },

    requestEmailCode: async (email) =>
        requestJson(
            `${API_URL}/auth/email-code/request`,
            {
                method: 'POST',
                body: JSON.stringify({ email }),
            },
            { fallbackError: 'Impossibile richiedere il codice di accesso' }
        ),

    verifyEmailCode: async (email, code) => {
        const data = await requestJson(
            `${API_URL}/auth/email-code/verify`,
            {
                method: 'POST',
                body: JSON.stringify({ email, code }),
            },
            { fallbackError: 'Codice non valido o scaduto' }
        );
        if (data?.csrf_token) setCsrfToken(data.csrf_token);
        return data;
    },

    getPasskeyLoginOptions: async (email) =>
        requestJson(
            `${API_URL}/auth/passkey/login/options`,
            {
                method: 'POST',
                body: JSON.stringify(email ? { email } : {}),
            },
            { fallbackError: 'Impossibile avviare accesso con Passkey' }
        ),

    verifyPasskeyLogin: async (challengeId, response) => {
        const data = await requestJson(
            `${API_URL}/auth/passkey/login/verify`,
            {
                method: 'POST',
                body: JSON.stringify({ challenge_id: challengeId, response }),
            },
            { fallbackError: 'Verifica Passkey non riuscita' }
        );
        if (data?.csrf_token) setCsrfToken(data.csrf_token);
        return data;
    },

    getPasskeyRegisterOptions: async () =>
        requestJson(
            `${API_URL}/auth/passkey/register/options`,
            {
                method: 'POST',
                body: JSON.stringify({}),
            },
            { requireCsrf: true, fallbackError: 'Impossibile avviare registrazione Passkey' }
        ),

    verifyPasskeyRegister: async (challengeId, response, deviceName) => {
        const data = await requestJson(
            `${API_URL}/auth/passkey/register/verify`,
            {
                method: 'POST',
                body: JSON.stringify({
                    challenge_id: challengeId,
                    response,
                    ...(deviceName ? { device_name: deviceName } : {}),
                }),
            },
            { requireCsrf: true, fallbackError: 'Impossibile completare registrazione Passkey' }
        );
        if (data?.csrf_token) setCsrfToken(data.csrf_token);
        return data;
    },

    // Login legacy di transizione (attivo solo con 0 passkey e ADMIN_LEGACY_LOGIN != 'off')
    login: async (username, password) => {
        const data = await requestJson(
            `${API_URL}/auth/login`,
            {
                method: 'POST',
                body: JSON.stringify({ username, password }),
            },
            { fallbackError: 'Credenziali non valide' }
        );
        if (data?.csrf_token) setCsrfToken(data.csrf_token);
        return data;
    },

    logout: async () => {
        try {
            await requestJson(
                `${API_URL}/auth/logout`,
                { method: 'POST', body: JSON.stringify({}) },
                { requireCsrf: true, fallbackError: 'Errore durante il logout' }
            );
        } finally {
            setCsrfToken(null);
        }
        return { ok: true };
    },

    getSecurityOverview: async (auditLimit = 40) =>
        requestJson(
            `${API_URL}/auth/security/overview?audit_limit=${encodeURIComponent(auditLimit)}`,
            { method: 'GET' },
            { fallbackError: 'Impossibile caricare le impostazioni di sicurezza' }
        ),

    inviteAdmin: async ({ email, display_name }) =>
        requestJson(
            `${API_URL}/auth/admins/invite`,
            {
                method: 'POST',
                body: JSON.stringify({ email, display_name }),
            },
            { requireCsrf: true, fallbackError: 'Impossibile invitare il nuovo amministratore' }
        ),

    disableAdmin: async (id) =>
        requestJson(
            `${API_URL}/auth/admins/${encodeURIComponent(id)}/disable`,
            { method: 'POST', body: JSON.stringify({}) },
            { requireCsrf: true, fallbackError: 'Impossibile disabilitare l\'amministratore' }
        ),

    revokePasskey: async (id) =>
        requestJson(
            `${API_URL}/auth/passkeys/${encodeURIComponent(id)}`,
            { method: 'DELETE' },
            { requireCsrf: true, fallbackError: 'Impossibile revocare la Passkey' }
        ),

    revokeSession: async (id) =>
        requestJson(
            `${API_URL}/auth/sessions/${encodeURIComponent(id)}`,
            { method: 'DELETE' },
            { requireCsrf: true, fallbackError: 'Impossibile revocare la sessione' }
        ),

    revokeAllSessions: async (keepCurrent = true) =>
        requestJson(
            `${API_URL}/auth/sessions/revoke-all`,
            {
                method: 'POST',
                body: JSON.stringify({ keep_current: keepCurrent }),
            },
            { requireCsrf: true, fallbackError: 'Impossibile revocare le sessioni' }
        ),

    // ------------------------------------------------------------------------
    // Products
    // ------------------------------------------------------------------------
    getProducts: async () => {
        const res = await fetch(`${API_URL}/products`, { credentials: 'include' });
        if (!res.ok) throw new Error('Failed to fetch products');
        return res.json();
    },

    addProduct: async (product) =>
        requestJson(
            `${API_URL}/products`,
            { method: 'POST', body: JSON.stringify(product) },
            { requireCsrf: true, fallbackError: 'Failed to add product' }
        ),

    updateProduct: async (id, product) =>
        requestJson(
            `${API_URL}/products/${id}`,
            { method: 'PUT', body: JSON.stringify(product) },
            { requireCsrf: true, fallbackError: 'Failed to update product' }
        ),

    deleteProduct: async (id) =>
        requestJson(
            `${API_URL}/products/${id}`,
            { method: 'DELETE' },
            { requireCsrf: true, fallbackError: 'Failed to delete product' }
        ),

    recalculateProductsPrices: async (percentage) =>
        requestJson(
            `${API_URL}/products/recalculate`,
            { method: 'POST', body: JSON.stringify({ percentage }) },
            { requireCsrf: true, fallbackError: 'Failed to recalculate product prices' }
        ),

    batchUpdateProducts: async (updates) =>
        requestJson(
            `${API_URL}/products/batch-update`,
            { method: 'POST', body: JSON.stringify({ updates }) },
            { requireCsrf: true, fallbackError: 'Failed to batch update products' }
        ),

    // ------------------------------------------------------------------------
    // Caterings
    // ------------------------------------------------------------------------
    getCaterings: async () => {
        const res = await fetch(`${API_URL}/caterings`, { credentials: 'include' });
        if (!res.ok) throw new Error('Failed to fetch caterings');
        return res.json();
    },

    createCatering: async (catering) =>
        requestJson(
            `${API_URL}/caterings`,
            { method: 'POST', body: JSON.stringify(catering) },
            { requireCsrf: true, fallbackError: 'Failed to create catering' }
        ),

    updateCatering: async (id, catering) =>
        requestJson(
            `${API_URL}/caterings/${id}`,
            { method: 'PUT', body: JSON.stringify(catering) },
            { requireCsrf: true, fallbackError: 'Failed to update catering' }
        ),

    deleteCatering: async (id) =>
        requestJson(
            `${API_URL}/caterings/${id}`,
            { method: 'DELETE' },
            { requireCsrf: true, fallbackError: 'Failed to delete catering' }
        ),

    reorderCaterings: async (packages) =>
        requestJson(
            `${API_URL}/caterings/reorder`,
            { method: 'PUT', body: JSON.stringify({ packages }) },
            { requireCsrf: true, fallbackError: 'Failed to reorder caterings' }
        ),

    recalculateCateringsPrices: async (percentage) =>
        requestJson(
            `${API_URL}/caterings/recalculate`,
            { method: 'POST', body: JSON.stringify({ percentage }) },
            { requireCsrf: true, fallbackError: 'Failed to recalculate catering prices' }
        ),

    batchUpdateCaterings: async (updates) =>
        requestJson(
            `${API_URL}/caterings/batch-update`,
            { method: 'POST', body: JSON.stringify({ updates }) },
            { requireCsrf: true, fallbackError: 'Failed to batch update caterings' }
        ),

    // ------------------------------------------------------------------------
    // Settings
    // ------------------------------------------------------------------------
    getSetting: async (key) => {
        const res = await fetch(`${API_URL}/settings/${key}`, { credentials: 'include' });
        if (!res.ok) throw new Error('Failed to fetch setting');
        return res.json();
    },

    updateSetting: async (key, value) =>
        requestJson(
            `${API_URL}/settings/${key}`,
            { method: 'PUT', body: JSON.stringify({ value }) },
            { requireCsrf: true, fallbackError: 'Failed to update setting' }
        ),

    // ------------------------------------------------------------------------
    // Reviews
    // ------------------------------------------------------------------------
    getReviews: async () => {
        const res = await fetch(`${API_URL}/reviews`, { credentials: 'include' });
        if (!res.ok) throw new Error('Failed to fetch reviews');
        return res.json();
    },

    createReview: async (review) => {
        const res = await fetch(`${API_URL}/reviews`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(review),
        });
        if (!res.ok) throw new Error('Failed to create review');
        return res.json();
    },

    deleteReview: async (id) =>
        requestJson(
            `${API_URL}/reviews/${id}`,
            { method: 'DELETE' },
            { requireCsrf: true, fallbackError: 'Failed to delete review' }
        ),

    updateReview: async (id, reviewData) =>
        requestJson(
            `${API_URL}/reviews/${id}`,
            { method: 'PUT', body: JSON.stringify(reviewData) },
            { requireCsrf: true, fallbackError: 'Failed to update review' }
        ),

    voteReview: async (id, type, action) => {
        const res = await fetch(`${API_URL}/reviews/${id}/vote`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type, action }),
        });
        if (!res.ok) throw new Error('Failed to vote on review');
        return res.json();
    },

    // ------------------------------------------------------------------------
    // Quotes
    // ------------------------------------------------------------------------
    getAiThoughts: async (prompt) => {
        const res = await fetch(`${API_URL}/quotes/ai-thoughts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt }),
        });
        if (!res.ok) return [];
        return res.json();
    },

    generateAiQuote: async (prompt, source = 'client') => {
        const res = await fetch(`${API_URL}/quotes/ai-generate`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt, source }),
        });
        if (!res.ok) {
            const msg = await parseErrorMessage(res, 'Failed to generate AI quote');
            throw new Error(msg);
        }
        return res.json();
    },

    createQuote: async (quote) => {
        const res = await fetch(`${API_URL}/quotes`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(quote),
        });
        if (!res.ok) throw new Error('Failed to save quote');
        return res.json();
    },

    getQuotes: async () =>
        requestJson(
            `${API_URL}/quotes`,
            { method: 'GET' },
            { fallbackError: 'Failed to fetch quotes' }
        ),

    getQuote: async (id) => {
        const res = await fetch(`${API_URL}/quotes/${id}`, { credentials: 'include' });
        if (!res.ok) throw new Error('Quote not found');
        return res.json();
    },

    deleteQuote: async (id) =>
        requestJson(
            `${API_URL}/quotes/${id}`,
            { method: 'DELETE' },
            { requireCsrf: true, fallbackError: 'Failed to delete quote' }
        ),

    getQuoteByMenuId: async (menuId) => {
        const res = await fetch(`${API_URL}/quotes/menu/${menuId}`, { credentials: 'include' });
        if (!res.ok) throw new Error('Menu not found');
        return res.json();
    },

    updateQuote: async (id, quoteData, total_price) => {
        const body =
            quoteData && typeof quoteData === 'object' && !Array.isArray(quoteData)
                ? quoteData
                : { items: quoteData, total_price };

        return requestJson(
            `${API_URL}/quotes/${id}`,
            { method: 'PUT', body: JSON.stringify(body) },
            { requireCsrf: true, fallbackError: 'Failed to update quote' }
        );
    },

    markQuoteSynced: async (id) =>
        requestJson(
            `${API_URL}/quotes/${id}/mark-synced`,
            { method: 'POST', body: JSON.stringify({}) },
            { requireCsrf: true, fallbackError: 'Failed to mark quote as synced' }
        ),

    calculateDelivery: async (data) =>
        requestJson(
            `${API_URL}/quotes/calculate-delivery`,
            { method: 'POST', body: JSON.stringify(data) },
            { requireCsrf: true, fallbackError: 'Errore nel calcolo del percorso di consegna' }
        ),

    // ------------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------------
    getEvents: async () => {
        const res = await fetch(`${API_URL}/events`, { credentials: 'include' });
        if (!res.ok) throw new Error('Failed to fetch events');
        return res.json();
    },

    getEventBySlug: async (slug) => {
        const res = await fetch(`${API_URL}/events/slug/${slug}`, { credentials: 'include' });
        if (!res.ok) throw new Error('Failed to fetch event');
        return res.json();
    },

    createEvent: async (event) =>
        requestJson(
            `${API_URL}/events`,
            { method: 'POST', body: JSON.stringify(event) },
            { requireCsrf: true, fallbackError: 'Failed to create event' }
        ),

    updateEvent: async (id, event) =>
        requestJson(
            `${API_URL}/events/${id}`,
            { method: 'PUT', body: JSON.stringify(event) },
            { requireCsrf: true, fallbackError: 'Failed to update event' }
        ),

    deleteEvent: async (id) =>
        requestJson(
            `${API_URL}/events/${id}`,
            { method: 'DELETE' },
            { requireCsrf: true, fallbackError: 'Failed to delete event' }
        ),

    reorderEvents: async (events) =>
        requestJson(
            `${API_URL}/events/reorder`,
            { method: 'PUT', body: JSON.stringify({ events }) },
            { requireCsrf: true, fallbackError: 'Failed to reorder events' }
        ),

    // ------------------------------------------------------------------------
    // Garage Vehicles (Admin)
    // ------------------------------------------------------------------------
    getVehicles: async () =>
        requestJson(
            `${API_URL}/vehicles`,
            { method: 'GET' },
            { fallbackError: 'Errore nel recupero dei veicoli dal garage' }
        ),

    analyzeVehicle: async (prompt) =>
        requestJson(
            `${API_URL}/vehicles/ai-analyze`,
            { method: 'POST', body: JSON.stringify({ prompt }) },
            { requireCsrf: true, fallbackError: "Errore nell'analisi del veicolo con IA" }
        ),

    createVehicle: async (data) =>
        requestJson(
            `${API_URL}/vehicles`,
            { method: 'POST', body: JSON.stringify(data) },
            { requireCsrf: true, fallbackError: 'Errore nel salvataggio del veicolo' }
        ),

    setDefaultVehicle: async (id) =>
        requestJson(
            `${API_URL}/vehicles/${id}/set-default`,
            { method: 'PUT', body: JSON.stringify({}) },
            { requireCsrf: true, fallbackError: "Errore nell'impostazione del veicolo predefinito" }
        ),

    deleteVehicle: async (id) =>
        requestJson(
            `${API_URL}/vehicles/${id}`,
            { method: 'DELETE' },
            { requireCsrf: true, fallbackError: "Errore nell'eliminazione del veicolo" }
        ),

    // ------------------------------------------------------------------------
    // Agent API Keys (Admin session cookie + CSRF)
    // ------------------------------------------------------------------------
    getAgentKeys: async () =>
        requestJson(
            `${API_URL}/agent-keys`,
            { method: 'GET' },
            { fallbackError: 'Errore nel recupero delle chiavi API' }
        ),

    createAgentKey: async (payload) =>
        requestJson(
            `${API_URL}/agent-keys`,
            { method: 'POST', body: JSON.stringify(payload) },
            { requireCsrf: true, fallbackError: 'Errore nella creazione della chiave API' }
        ),

    revokeAgentKey: async (id) =>
        requestJson(
            `${API_URL}/agent-keys/${id}`,
            { method: 'DELETE' },
            { requireCsrf: true, fallbackError: 'Errore nella revoca della chiave API' }
        ),

    // ------------------------------------------------------------------------
    // Bacheca tra Muse (Admin session cookie + CSRF)
    // ------------------------------------------------------------------------
    getBachecaSignalUrl: (signalToken) => {
        const origin = (BASE_URL || (typeof window !== 'undefined' ? window.location.origin : '')).replace(/\/+$/, '');
        return `${origin}/api/bacheca/signal/${signalToken}`;
    },

    getBachecaParticipants: async () =>
        bachecaAdminRequest('/participants', {}, 'Errore nel recupero dei partecipanti Bacheca'),

    createBachecaParticipant: async (payload) =>
        bachecaAdminRequest(
            '/participants',
            { method: 'POST', body: JSON.stringify(payload) },
            'Errore nella creazione del partecipante Bacheca'
        ),

    toggleBachecaParticipant: async (id, active) =>
        bachecaAdminRequest(
            `/participants/${encodeURIComponent(id)}/toggle`,
            {
                method: 'POST',
                body: JSON.stringify(active === undefined ? {} : { active }),
            },
            'Errore nel cambio stato del partecipante Bacheca'
        ),

    getBachecaKeys: async (participantId) => {
        const query = participantId ? `?participant_id=${encodeURIComponent(participantId)}` : '';
        return bachecaAdminRequest(`/keys${query}`, {}, 'Errore nel recupero delle chiavi API Bacheca');
    },

    createBachecaKey: async (participantId, payload) =>
        bachecaAdminRequest(
            `/participants/${encodeURIComponent(participantId)}/keys`,
            { method: 'POST', body: JSON.stringify(payload) },
            'Errore nella generazione della chiave API Bacheca'
        ),

    revokeBachecaKey: async (keyId) =>
        bachecaAdminRequest(
            `/keys/${encodeURIComponent(keyId)}/revoke`,
            { method: 'POST', body: JSON.stringify({}) },
            'Errore nella revoca della chiave API Bacheca'
        ),

    getBachecaAudit: async (limit = 50) =>
        bachecaAdminRequest(
            `/audit?limit=${encodeURIComponent(limit)}`,
            {},
            'Errore nel recupero del registro audit Bacheca'
        ),
};
