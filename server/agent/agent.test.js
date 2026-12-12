import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';

import { createAgentRouter } from './routes.js';
import { createAgentKeysRouter, MAX_ACTIVE_KEYS } from './keys-routes.js';
import { createAgentStore } from './store.js';
import { generateApiKey } from './auth.js';

/**
 * Store in-memory per test isolati senza dipendenza da PostgreSQL.
 */
function createMemoryStore(nowFn = Date.now) {
  let nextKeyId = 1;
  let nextProductId = 1;
  let nextCateringId = 1;
  let nextAuditId = 1;
  let nextIdempId = 1;

  const keys = [];
  const quotes = [];
  const products = [];
  const caterings = [];
  const auditLogs = [];
  const idempotencyKeys = [];

  function clone(v) {
    return structuredClone(v);
  }

  function hydrateCatering(cat) {
    const hydratedItems = (cat.items || []).map((item, idx) => {
      const prod = products.find((p) => p.id === item.product_id) || {};
      return {
        product_id: item.product_id,
        quantity: item.quantity,
        name: item.name ?? prod.name ?? null,
        description: item.description ?? prod.description ?? null,
        price_per_kg: item.price_per_kg ?? prod.price_per_kg ?? null,
        image_url: item.image_url ?? prod.image_url ?? null,
        images: prod.images ?? [],
        pieces_per_kg: prod.pieces_per_kg ?? null,
        min_order_quantity: prod.min_order_quantity ?? 1,
        order_increment: prod.order_increment ?? 1,
        show_servings: prod.show_servings ?? false,
        servings_per_unit: prod.servings_per_unit ?? null,
        allow_multiple: prod.allow_multiple ?? false,
        max_order_quantity: prod.max_order_quantity ?? null,
        is_gluten_free: item.is_gluten_free ?? prod.is_gluten_free ?? false,
        is_lactose_free: item.is_lactose_free ?? prod.is_lactose_free ?? false,
        is_vegetarian: item.is_vegetarian ?? prod.is_vegetarian ?? false,
        is_vegan: item.is_vegan ?? prod.is_vegan ?? false,
        is_traditional: item.is_traditional ?? prod.is_traditional ?? false,
        is_sold_by_piece: item.is_sold_by_piece ?? prod.is_sold_by_piece ?? false,
        price_per_piece: item.price_per_piece ?? prod.price_per_piece ?? null,
        hide_quantity: prod.hide_quantity ?? false,
        hide_unit_price: prod.hide_unit_price ?? false,
        sort_order: item.sort_order ?? idx,
      };
    });
    const { items: _ignored, ...rest } = cat;
    return { ...clone(rest), items: hydratedItems };
  }

  function stripKeyHash(row) {
    const copy = clone(row);
    delete copy.key_hash;
    return copy;
  }

  return {
    _state: { keys, quotes, products, caterings, auditLogs, idempotencyKeys },

    async findApiKeyByHash(keyHash) {
      const row = keys.find((k) => k.key_hash === keyHash);
      return row ? clone(row) : null;
    },

    async touchApiKeyLastUsed(keyId) {
      const row = keys.find((k) => k.id === keyId);
      if (row) {
        row.last_used_at = new Date(nowFn()).toISOString();
      }
    },

    async listApiKeys() {
      return keys
        .slice()
        .sort((a, b) => b.id - a.id)
        .map(stripKeyHash);
    },

    async countActiveApiKeys() {
      return keys.filter((k) => !k.revoked_at).length;
    },

    async createApiKey({ name, key_prefix, key_hash, scopes, owner = null }) {
      const row = {
        id: nextKeyId++,
        name,
        key_prefix,
        key_hash,
        scopes: [...scopes],
        owner,
        created_at: new Date(nowFn()).toISOString(),
        last_used_at: null,
        revoked_at: null,
      };
      keys.push(row);
      return stripKeyHash(row);
    },

    async revokeApiKey(id) {
      const row = keys.find((k) => k.id === id);
      if (!row) return null;
      if (!row.revoked_at) {
        row.revoked_at = new Date(nowFn()).toISOString();
      }
      return stripKeyHash(row);
    },

    async writeAuditLog({ key_id = null, action, resource, resource_id = null, details = null }) {
      auditLogs.push({
        id: nextAuditId++,
        key_id,
        action,
        resource,
        resource_id: resource_id !== null && resource_id !== undefined ? String(resource_id) : null,
        details: details ? clone(details) : null,
        created_at: new Date(nowFn()).toISOString(),
      });
    },

    async findIdempotencyKey(keyId, idempotencyKey) {
      const entry = idempotencyKeys.find(
        (e) => e.key_id === keyId && e.idempotency_key === idempotencyKey
      );
      return entry ? clone(entry) : null;
    },

    async saveIdempotencyKey({
      key_id,
      idempotency_key,
      method,
      path,
      request_hash,
      response_status,
      response_body,
    }) {
      const idx = idempotencyKeys.findIndex(
        (e) => e.key_id === key_id && e.idempotency_key === idempotency_key
      );
      const record = {
        id: idx >= 0 ? idempotencyKeys[idx].id : nextIdempId++,
        key_id,
        idempotency_key,
        method,
        path,
        request_hash,
        response_status,
        response_body: clone(response_body),
        created_at: new Date(nowFn()).toISOString(),
      };
      if (idx >= 0) {
        idempotencyKeys[idx] = record;
      } else {
        idempotencyKeys.push(record);
      }
    },

    async listQuotes({ limit = 50, offset = 0, needs_sync, q, event_date_from, event_date_to } = {}) {
      let filtered = quotes.slice();
      if (needs_sync !== undefined) {
        filtered = filtered.filter((item) => Boolean(item.needs_sync) === needs_sync);
      }
      if (q) {
        const term = q.toLowerCase();
        filtered = filtered.filter((item) => (item.client_name || '').toLowerCase().includes(term));
      }
      if (event_date_from) {
        filtered = filtered.filter((item) => item.event_date && item.event_date >= event_date_from);
      }
      if (event_date_to) {
        filtered = filtered.filter((item) => item.event_date && item.event_date <= event_date_to);
      }
      filtered.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      return {
        rows: filtered.slice(offset, offset + limit).map(clone),
        total: filtered.length,
      };
    },

    async getQuoteById(id) {
      const row = quotes.find((q) => q.id === id);
      return row ? clone(row) : null;
    },

    async createQuote(data) {
      const ts = new Date(nowFn()).toISOString();
      const row = {
        id: crypto.randomUUID(),
        items: clone(data.items),
        total_price: data.total_price,
        is_gluten_free: data.is_gluten_free || false,
        is_lactose_free: data.is_lactose_free || false,
        is_vegetarian: data.is_vegetarian || false,
        is_vegan: data.is_vegan || false,
        is_traditional: data.is_traditional || false,
        notes: data.notes ?? null,
        menu_notes: data.menu_notes ?? null,
        event_date: data.event_date ?? null,
        client_name: data.client_name ?? null,
        needs_sync: true,
        suggested_total: null,
        menu_id: crypto.randomUUID(),
        created_at: ts,
        updated_at: ts,
      };
      quotes.push(row);
      return clone(row);
    },

    async updateQuote(id, data) {
      const idx = quotes.findIndex((q) => q.id === id);
      if (idx < 0) return null;
      const updated = {
        ...quotes[idx],
        items: clone(data.items),
        total_price: data.total_price,
        is_gluten_free: data.is_gluten_free || false,
        is_lactose_free: data.is_lactose_free || false,
        is_vegetarian: data.is_vegetarian || false,
        is_vegan: data.is_vegan || false,
        is_traditional: data.is_traditional || false,
        notes: data.notes ?? null,
        menu_notes: data.menu_notes ?? null,
        event_date: data.event_date ?? null,
        client_name: data.client_name ?? null,
        needs_sync: true,
        updated_at: new Date(nowFn()).toISOString(),
      };
      quotes[idx] = updated;
      return clone(updated);
    },

    async deleteQuote(id) {
      const idx = quotes.findIndex((q) => q.id === id);
      if (idx < 0) return null;
      const [removed] = quotes.splice(idx, 1);
      return { id: removed.id };
    },

    async markQuoteSynced(id) {
      const row = quotes.find((q) => q.id === id);
      if (!row) return null;
      row.needs_sync = false;
      return clone(row);
    },

    async listProducts({ limit = 50, offset = 0, q, is_visible } = {}) {
      let filtered = products.slice();
      if (q) {
        const term = q.toLowerCase();
        filtered = filtered.filter((p) => (p.name || '').toLowerCase().includes(term));
      }
      if (is_visible !== undefined) {
        filtered = filtered.filter((p) => Boolean(p.is_visible) === is_visible);
      }
      filtered.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
      return {
        rows: filtered.slice(offset, offset + limit).map(clone),
        total: filtered.length,
      };
    },

    async getProductById(id) {
      const row = products.find((p) => p.id === id);
      return row ? clone(row) : null;
    },

    async createProduct(data) {
      const images =
        data.images !== undefined ? data.images || [] : data.image_url ? [data.image_url] : [];
      const image_url = images.length > 0 ? images[0] : data.image_url ?? null;
      const row = {
        id: nextProductId++,
        name: data.name,
        description: data.description ?? null,
        menu_description: data.menu_description ?? null,
        price_per_kg: data.price_per_kg,
        image_url,
        pieces_per_kg: data.pieces_per_kg ?? null,
        min_order_quantity: data.min_order_quantity ?? 1,
        order_increment: data.order_increment ?? 1,
        show_servings: data.show_servings || false,
        servings_per_unit: data.servings_per_unit ?? null,
        is_visible: data.is_visible !== undefined ? data.is_visible : true,
        hide_at: data.hide_at ?? null,
        allow_multiple: data.allow_multiple || false,
        max_order_quantity: data.max_order_quantity ?? null,
        images,
        is_gluten_free: data.is_gluten_free || false,
        is_lactose_free: data.is_lactose_free || false,
        is_vegetarian: data.is_vegetarian || false,
        is_vegan: data.is_vegan || false,
        is_traditional: data.is_traditional || false,
        is_savory: data.is_savory || false,
        is_sweet: data.is_sweet || false,
        is_sold_by_piece: data.is_sold_by_piece || false,
        price_per_piece: data.price_per_piece ?? null,
        hide_quantity: data.hide_quantity || false,
        hide_unit_price: data.hide_unit_price || false,
        hide_in_menu: data.hide_in_menu || false,
        hide_from_quotes: data.hide_from_quotes || false,
        created_at: new Date(nowFn()).toISOString(),
      };
      products.push(row);
      return clone(row);
    },

    async updateProduct(id, patch) {
      const idx = products.findIndex((p) => p.id === id);
      if (idx < 0) return null;
      const updated = { ...products[idx], ...clone(patch) };
      if (patch.images !== undefined) {
        updated.images = patch.images || [];
        if (patch.image_url === undefined) {
          updated.image_url = updated.images[0] ?? null;
        }
      } else if (patch.image_url !== undefined && patch.image_url !== null) {
        updated.images = [patch.image_url];
      }
      products[idx] = updated;
      return clone(updated);
    },

    async deleteProduct(id) {
      const idx = products.findIndex((p) => p.id === id);
      if (idx < 0) return null;
      const [removed] = products.splice(idx, 1);
      return { id: removed.id };
    },

    async listCaterings({ limit = 50, offset = 0, q, is_visible } = {}) {
      let filtered = caterings.slice();
      if (q) {
        const term = q.toLowerCase();
        filtered = filtered.filter((c) => (c.name || '').toLowerCase().includes(term));
      }
      if (is_visible !== undefined) {
        filtered = filtered.filter((c) => Boolean(c.is_visible) === is_visible);
      }
      filtered.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || b.id - a.id);
      return {
        rows: filtered.slice(offset, offset + limit).map(hydrateCatering),
        total: filtered.length,
      };
    },

    async getCateringById(id) {
      const row = caterings.find((c) => c.id === id);
      return row ? hydrateCatering(row) : null;
    },

    async createCatering(data) {
      const images =
        data.images !== undefined ? data.images || [] : data.image_url ? [data.image_url] : [];
      const image_url = images.length > 0 ? images[0] : data.image_url ?? null;
      const row = {
        id: nextCateringId++,
        name: data.name,
        description: data.description ?? null,
        total_price: data.total_price ?? null,
        image_url,
        discount_percentage: data.discount_percentage ?? 0,
        images,
        is_gluten_free: data.is_gluten_free || false,
        is_lactose_free: data.is_lactose_free || false,
        is_vegetarian: data.is_vegetarian || false,
        is_vegan: data.is_vegan || false,
        is_traditional: data.is_traditional || false,
        is_visible: data.is_visible !== undefined ? data.is_visible : true,
        hide_at: data.hide_at ?? null,
        sort_order: data.sort_order ?? 0,
        created_at: new Date(nowFn()).toISOString(),
        items: clone(data.items || []),
      };
      caterings.push(row);
      return hydrateCatering(row);
    },

    async updateCatering(id, patch) {
      const idx = caterings.findIndex((c) => c.id === id);
      if (idx < 0) return null;
      const updated = { ...caterings[idx], ...clone(patch) };
      if (patch.images !== undefined) {
        updated.images = patch.images || [];
        if (patch.image_url === undefined) {
          updated.image_url = updated.images[0] ?? null;
        }
      } else if (patch.image_url !== undefined && patch.image_url !== null) {
        updated.images = [patch.image_url];
      }
      if (patch.items === undefined) {
        updated.items = caterings[idx].items;
      }
      caterings[idx] = updated;
      return hydrateCatering(updated);
    },

    async deleteCatering(id) {
      const idx = caterings.findIndex((c) => c.id === id);
      if (idx < 0) return null;
      const [removed] = caterings.splice(idx, 1);
      return { id: removed.id };
    },
  };
}

async function createTestApp(options = {}) {
  let fakeNow = options.initialNow ?? 1_700_000_000_000;
  const nowFn = () => fakeNow;
  const store = createMemoryStore(nowFn);

  const app = express();
  app.use(express.json());
  app.use(
    '/api/agent',
    createAgentRouter({
      store,
      rateLimitWindowMs: options.rateLimitWindowMs ?? 60_000,
      rateLimitMax: options.rateLimitMax ?? 120,
      now: nowFn,
    })
  );
  app.use(
    '/api/agent-keys',
    createAgentKeysRouter({
      store,
      adminToken: options.adminToken ?? 'test-admin-token',
      rateLimitWindowMs: 60_000,
      rateLimitMax: 200,
      now: nowFn,
    })
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function request(method, path, { body, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    let payload;
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: payload,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, headers: res.headers, body: json };
  }

  async function seedKey(name, scopes) {
    const { rawKey, keyPrefix, keyHash } = generateApiKey();
    const record = await store.createApiKey({
      name,
      key_prefix: keyPrefix,
      key_hash: keyHash,
      scopes,
    });
    return { rawKey, record };
  }

  return {
    store,
    baseUrl,
    request,
    seedKey,
    advanceTimeMs(ms) {
      fakeNow += ms;
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test('Auth 401/403, /me e last_used_at', async () => {
  const ctx = await createTestApp();
  try {
    // 1. Senza header -> 401
    const noAuth = await ctx.request('GET', '/api/agent/me');
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.body.error.code, 'UNAUTHORIZED');

    // 2. Token malformato -> 401
    const badPrefix = await ctx.request('GET', '/api/agent/me', {
      headers: { Authorization: 'Bearer wrong_token' },
    });
    assert.equal(badPrefix.status, 401);

    // 3. Token formato giusto ma inesistente -> 401
    const unknownKey = await ctx.request('GET', '/api/agent/me', {
      headers: { Authorization: 'Bearer mck_live_nonexistent_token_1234567890' },
    });
    assert.equal(unknownKey.status, 401);

    // 4. Chiave read-only valida -> GET /me 200 senza key_hash
    const { rawKey, record } = await ctx.seedKey('Reader', ['quotes:read']);
    assert.ok(rawKey.startsWith('mck_live_'));
    assert.ok(rawKey.length >= 50);

    const me = await ctx.request('GET', '/api/agent/me', {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    assert.equal(me.status, 200);
    assert.equal(me.body.name, 'Reader');
    assert.deepEqual(me.body.scopes, ['quotes:read']);
    assert.equal(me.body.key_hash, undefined);

    // Verifica aggiornamento last_used_at (fire-and-forget)
    await new Promise((r) => setTimeout(r, 15));
    const storedKey = ctx.store._state.keys.find((k) => k.id === record.id);
    assert.ok(storedKey.last_used_at);

    // 5. Scope insufficiente -> 403
    const writeBlocked = await ctx.request('POST', '/api/agent/quotes', {
      headers: { Authorization: `Bearer ${rawKey}` },
      body: { items: [{ name: 'Pizzette', quantity: 2, price_per_kg: 15 }] },
    });
    assert.equal(writeBlocked.status, 403);
    assert.equal(writeBlocked.body.error.code, 'FORBIDDEN');

    const productsBlocked = await ctx.request('GET', '/api/agent/products', {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    assert.equal(productsBlocked.status, 403);
  } finally {
    await ctx.close();
  }
});

test('Rate limit 429 per chiave/IP', async () => {
  const ctx = await createTestApp({ rateLimitMax: 3, rateLimitWindowMs: 60_000 });
  try {
    const { rawKey } = await ctx.seedKey('Limited', ['quotes:read']);
    const headers = { Authorization: `Bearer ${rawKey}` };

    for (let i = 0; i < 3; i += 1) {
      const res = await ctx.request('GET', '/api/agent/me', { headers });
      // Ogni chiamata consuma 1 su ip e 1 su key, quindi 3 chiamate passano
      assert.equal(res.status, 200);
    }

    const fourth = await ctx.request('GET', '/api/agent/me', { headers });
    assert.equal(fourth.status, 429);
    assert.equal(fourth.body.error.code, 'RATE_LIMIT_EXCEEDED');
    assert.ok(fourth.headers.get('retry-after'));
  } finally {
    await ctx.close();
  }
});

test('Quotes CRUD, share_text, calcolo totale server, filtri e mark-synced', async () => {
  const ctx = await createTestApp();
  try {
    const { rawKey } = await ctx.seedKey('QuotesFull', [
      'quotes:read',
      'quotes:write',
      'quotes:delete',
    ]);
    const headers = { Authorization: `Bearer ${rawKey}` };

    // Creazione con total_price errato -> server ricalcola e segnala total_recalculated=true
    const createRes = await ctx.request('POST', '/api/agent/quotes', {
      headers: {
        ...headers,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'musecatering.it',
      },
      body: {
        client_name: 'Mario Rossi',
        event_date: '2026-06-15',
        notes: 'Consegna ore 18:00',
        is_gluten_free: true,
        total_price: 999.99,
        items: [
          {
            name: 'Tramezzini misti',
            quantity: 2,
            is_sold_by_piece: false,
            price_per_kg: 24.5,
          },
          {
            name: 'Mini burger',
            quantity: 10,
            is_sold_by_piece: true,
            price_per_piece: 1.5,
          },
          {
            id: 'imballaggio_service',
            name: 'Imballaggio',
            quantity: 1,
            is_sold_by_piece: true,
            price_per_piece: 12,
            is_packaging: true,
          },
        ],
      },
    });

    assert.equal(createRes.status, 201);
    const quote = createRes.body;
    // 2 * 24.5 + 10 * 1.5 + 1 * 12 = 49 + 15 + 12 = 76
    assert.equal(quote.total_price, 76);
    assert.equal(quote.total_recalculated, true);
    assert.equal(quote.needs_sync, true);
    assert.equal(quote.code, `[MC-ID: ${quote.id}]`);
    assert.equal(quote.public_url, `https://musecatering.it/quote/${quote.id}`);

    // Verifica formato share_text identico a QuoteManager
    const expectedShareText = [
      'Riepilogo preventivo',
      'Nome: Mario Rossi',
      'Data evento: 15/06/2026',
      'Prodotti:',
      '- Tramezzini misti (2 kg)',
      '- Mini burger (10 pz)',
      '- Imballaggio',
      '',
      'Totale: € 76.00',
      '',
      'Note sul preventivo:',
      'Consegna ore 18:00',
      '',
      `Link della pagina share: https://musecatering.it/quote/${quote.id}`,
      '',
      `[MC-ID: ${quote.id}]`,
    ].join('\n');
    assert.equal(quote.share_text, expectedShareText);

    // Creazione con total_price entro tolleranza 0.01 -> total_recalculated=false
    const secondRes = await ctx.request('POST', '/api/agent/quotes', {
      headers,
      body: {
        client_name: 'Giulia Bianchi',
        event_date: '2026-07-20',
        total_price: 30.005,
        items: [{ name: 'Focaccia', quantity: 2, is_sold_by_piece: false, price_per_kg: 15 }],
      },
    });
    assert.equal(secondRes.status, 201);
    assert.equal(secondRes.body.total_price, 30);
    assert.equal(secondRes.body.total_recalculated, false);

    // mark-synced sul primo preventivo
    const syncedRes = await ctx.request('POST', `/api/agent/quotes/${quote.id}/mark-synced`, {
      headers,
    });
    assert.equal(syncedRes.status, 200);
    assert.equal(syncedRes.body.needs_sync, false);

    // Filtri GET /quotes
    const unsyncedList = await ctx.request('GET', '/api/agent/quotes?needs_sync=true&q=giulia', {
      headers,
    });
    assert.equal(unsyncedList.status, 200);
    assert.equal(unsyncedList.body.quotes.length, 1);
    assert.equal(unsyncedList.body.quotes[0].client_name, 'Giulia Bianchi');
    assert.equal(unsyncedList.body.pagination.total, 1);

    const dateFiltered = await ctx.request(
      'GET',
      '/api/agent/quotes?event_date_from=2026-06-01&event_date_to=2026-06-30',
      { headers }
    );
    assert.equal(dateFiltered.status, 200);
    assert.equal(dateFiltered.body.quotes.length, 1);
    assert.equal(dateFiltered.body.quotes[0].id, quote.id);

    // PATCH parziale reimposta needs_sync=true e aggiorna updated_at
    const prevUpdatedAt = quote.updated_at;
    ctx.advanceTimeMs(5000);
    const patchRes = await ctx.request('PATCH', `/api/agent/quotes/${quote.id}`, {
      headers,
      body: { notes: 'Consegna ore 19:00' },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.needs_sync, true);
    assert.equal(patchRes.body.notes, 'Consegna ore 19:00');
    assert.equal(patchRes.body.total_price, 76);
    assert.notEqual(patchRes.body.updated_at, prevUpdatedAt);

    // GET singolo
    const getRes = await ctx.request('GET', `/api/agent/quotes/${quote.id}`, { headers });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.id, quote.id);

    // DELETE
    const delRes = await ctx.request('DELETE', `/api/agent/quotes/${quote.id}`, { headers });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.deleted, true);

    const afterDel = await ctx.request('GET', `/api/agent/quotes/${quote.id}`, { headers });
    assert.equal(afterDel.status, 404);
    assert.equal(afterDel.body.error.code, 'NOT_FOUND');

    // Audit log registrato per create, create, mark_synced, update, delete
    const actions = ctx.store._state.auditLogs.map((l) => `${l.resource}:${l.action}`);
    assert.deepEqual(actions, [
      'quote:create',
      'quote:create',
      'quote:mark_synced',
      'quote:update',
      'quote:delete',
    ]);
  } finally {
    await ctx.close();
  }
});

test('Products e Caterings CRUD completo (inclusi items)', async () => {
  const ctx = await createTestApp();
  try {
    const { rawKey } = await ctx.seedKey('CatalogAdmin', [
      'products:read',
      'products:write',
      'products:delete',
      'caterings:read',
      'caterings:write',
      'caterings:delete',
    ]);
    const headers = { Authorization: `Bearer ${rawKey}` };

    // Create product
    const p1Res = await ctx.request('POST', '/api/agent/products', {
      headers,
      body: {
        name: 'Torta Salata',
        description: 'Verdure di stagione',
        price_per_kg: 22.5,
        is_vegetarian: true,
        is_visible: true,
      },
    });
    assert.equal(p1Res.status, 201);
    const p1 = p1Res.body;
    assert.equal(p1.name, 'Torta Salata');

    // List & filter products
    const listProd = await ctx.request('GET', '/api/agent/products?q=torta&is_visible=true', {
      headers,
    });
    assert.equal(listProd.status, 200);
    assert.equal(listProd.body.products.length, 1);

    // Patch product
    const patchProd = await ctx.request('PATCH', `/api/agent/products/${p1.id}`, {
      headers,
      body: { price_per_kg: 25 },
    });
    assert.equal(patchProd.status, 200);
    assert.equal(patchProd.body.price_per_kg, 25);

    // Create catering with items
    const catRes = await ctx.request('POST', '/api/agent/caterings', {
      headers,
      body: {
        name: 'Buffet Primavera',
        description: 'Pacchetto 20 persone',
        total_price: 250,
        discount_percentage: 10,
        is_vegetarian: true,
        items: [{ product_id: p1.id, quantity: 3 }],
      },
    });
    assert.equal(catRes.status, 201);
    const cat = catRes.body;
    assert.equal(cat.name, 'Buffet Primavera');
    assert.equal(cat.items.length, 1);
    assert.equal(cat.items[0].product_id, p1.id);
    assert.equal(cat.items[0].name, 'Torta Salata');

    // Get catering
    const getCat = await ctx.request('GET', `/api/agent/caterings/${cat.id}`, { headers });
    assert.equal(getCat.status, 200);
    assert.equal(getCat.body.items.length, 1);

    // Partial PATCH without items keeps existing items
    const patchCat = await ctx.request('PATCH', `/api/agent/caterings/${cat.id}`, {
      headers,
      body: { total_price: 270 },
    });
    assert.equal(patchCat.status, 200);
    assert.equal(patchCat.body.total_price, 270);
    assert.equal(patchCat.body.items.length, 1);

    // Delete catering & product
    const delCat = await ctx.request('DELETE', `/api/agent/caterings/${cat.id}`, { headers });
    assert.equal(delCat.status, 200);
    assert.equal((await ctx.request('GET', `/api/agent/caterings/${cat.id}`, { headers })).status, 404);

    const delProd = await ctx.request('DELETE', `/api/agent/products/${p1.id}`, { headers });
    assert.equal(delProd.status, 200);
    assert.equal((await ctx.request('GET', `/api/agent/products/${p1.id}`, { headers })).status, 404);
  } finally {
    await ctx.close();
  }
});

test('Validazione strict 422 su campi sconosciuti e input invalidi', async () => {
  const ctx = await createTestApp();
  try {
    const { rawKey } = await ctx.seedKey('Validator', [
      'quotes:write',
      'products:write',
      'caterings:write',
    ]);
    const headers = { Authorization: `Bearer ${rawKey}` };

    // Campo sconosciuto su quote
    const unknownQuoteField = await ctx.request('POST', '/api/agent/quotes', {
      headers,
      body: {
        items: [{ name: 'Panini', quantity: 1, price_per_kg: 10 }],
        evil_mass_assign: true,
      },
    });
    assert.equal(unknownQuoteField.status, 422);
    assert.equal(unknownQuoteField.body.error.code, 'VALIDATION_ERROR');

    // Campo sconosciuto dentro item quote
    const unknownItemField = await ctx.request('POST', '/api/agent/quotes', {
      headers,
      body: {
        items: [{ name: 'Panini', quantity: 1, price_per_kg: 10, secret: 'x' }],
      },
    });
    assert.equal(unknownItemField.status, 422);

    // Quantità <= 0
    const badQty = await ctx.request('POST', '/api/agent/quotes', {
      headers,
      body: {
        items: [{ name: 'Panini', quantity: 0, price_per_kg: 10 }],
      },
    });
    assert.equal(badQty.status, 422);

    // Data evento non valida
    const badDate = await ctx.request('POST', '/api/agent/quotes', {
      headers,
      body: {
        event_date: '2026-02-30',
        items: [{ name: 'Panini', quantity: 1, price_per_kg: 10 }],
      },
    });
    assert.equal(badDate.status, 422);

    // Campo sconosciuto su product
    const badProd = await ctx.request('POST', '/api/agent/products', {
      headers,
      body: { name: 'Test', price_per_kg: 10, foo: 'bar' },
    });
    assert.equal(badProd.status, 422);

    // Campo sconosciuto su catering item
    const badCat = await ctx.request('POST', '/api/agent/caterings', {
      headers,
      body: { name: 'Menu', items: [{ product_id: 1, quantity: 2, extra: 1 }] },
    });
    assert.equal(badCat.status, 422);
  } finally {
    await ctx.close();
  }
});

test('Idempotenza POST: replay entro 24h, conflitto 409 su body diverso e scadenza 24h', async () => {
  const ctx = await createTestApp();
  try {
    const { rawKey } = await ctx.seedKey('Idempotent', ['quotes:write']);
    const headers = {
      Authorization: `Bearer ${rawKey}`,
      'Idempotency-Key': 'req-quote-001',
    };
    const bodyA = {
      client_name: 'Cliente A',
      items: [{ name: 'Lasagna', quantity: 2, price_per_kg: 18 }],
    };

    const first = await ctx.request('POST', '/api/agent/quotes', { headers, body: bodyA });
    assert.equal(first.status, 201);
    assert.equal(first.headers.get('idempotency-replayed'), null);
    assert.equal(ctx.store._state.quotes.length, 1);

    // Replay identico (ordine chiavi diverso ma stesso contenuto canonico)
    const replay = await ctx.request('POST', '/api/agent/quotes', {
      headers,
      body: {
        items: [{ price_per_kg: 18, quantity: 2, name: 'Lasagna' }],
        client_name: 'Cliente A',
      },
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotency-replayed'), 'true');
    assert.equal(replay.body.id, first.body.id);
    assert.equal(ctx.store._state.quotes.length, 1);

    // Stessa chiave ma body diverso -> 409 Conflict
    const conflict = await ctx.request('POST', '/api/agent/quotes', {
      headers,
      body: {
        client_name: 'Cliente B',
        items: [{ name: 'Lasagna', quantity: 2, price_per_kg: 18 }],
      },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(ctx.store._state.quotes.length, 1);

    // Dopo 24h la stessa Idempotency-Key può essere riutilizzata
    ctx.advanceTimeMs(24 * 60 * 60 * 1000 + 1000);
    const afterExpiry = await ctx.request('POST', '/api/agent/quotes', { headers, body: bodyA });
    assert.equal(afterExpiry.status, 201);
    assert.notEqual(afterExpiry.body.id, first.body.id);
    assert.equal(ctx.store._state.quotes.length, 2);
  } finally {
    await ctx.close();
  }
});

test('Gestione chiavi admin: auth, creazione una-tantum, revoca, limite max 10 chiavi attive', async () => {
  const ctx = await createTestApp({ adminToken: 'super-secret-admin' });
  try {
    // Senza auth admin -> 401
    const unauth = await ctx.request('GET', '/api/agent-keys');
    assert.equal(unauth.status, 401);

    const adminHeaders = { Authorization: 'Bearer super-secret-admin' };

    // Validazione strict su scope invalido -> 422
    const invalidScope = await ctx.request('POST', '/api/agent-keys', {
      headers: adminHeaders,
      body: { name: 'Bad', scopes: ['admin:all'] },
    });
    assert.equal(invalidScope.status, 422);

    // Crea 10 chiavi attive
    const createdKeys = [];
    for (let i = 1; i <= MAX_ACTIVE_KEYS; i += 1) {
      const res = await ctx.request('POST', '/api/agent-keys', {
        headers: adminHeaders,
        body: { name: `Key ${i}`, scopes: ['quotes:read'] },
      });
      assert.equal(res.status, 201);
      assert.ok(res.body.api_key.startsWith('mck_live_'));
      assert.equal(res.body.key.key_hash, undefined);
      createdKeys.push(res.body);
    }

    // Lista non contiene mai hash o chiavi in chiaro
    const listRes = await ctx.request('GET', '/api/agent-keys', { headers: adminHeaders });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.active_count, MAX_ACTIVE_KEYS);
    assert.equal(listRes.body.keys.length, MAX_ACTIVE_KEYS);
    for (const k of listRes.body.keys) {
      assert.equal(k.key_hash, undefined);
      assert.equal(k.api_key, undefined);
    }

    // 11ª chiave bloccata con 409
    const eleventh = await ctx.request('POST', '/api/agent-keys', {
      headers: adminHeaders,
      body: { name: 'Key 11', scopes: ['quotes:read'] },
    });
    assert.equal(eleventh.status, 409);
    assert.equal(eleventh.body.error.code, 'MAX_KEYS_REACHED');

    // La chiave #1 funziona su /api/agent/me prima della revoca
    const firstKey = createdKeys[0];
    const okBefore = await ctx.request('GET', '/api/agent/me', {
      headers: { Authorization: `Bearer ${firstKey.api_key}` },
    });
    assert.equal(okBefore.status, 200);

    // Revoca chiave #1
    const revokeRes = await ctx.request('DELETE', `/api/agent-keys/${firstKey.key.id}`, {
      headers: adminHeaders,
    });
    assert.equal(revokeRes.status, 200);
    assert.ok(revokeRes.body.key.revoked_at);

    // La chiave revocata viene subito rifiutata con 401
    const blockedAfter = await ctx.request('GET', '/api/agent/me', {
      headers: { Authorization: `Bearer ${firstKey.api_key}` },
    });
    assert.equal(blockedAfter.status, 401);

    // Dopo la revoca è possibile creare una nuova chiave (torna a 10 attive)
    const replacement = await ctx.request('POST', '/api/agent-keys', {
      headers: adminHeaders,
      body: { name: 'Replacement', scopes: ['quotes:read', 'quotes:write'] },
    });
    assert.equal(replacement.status, 201);
  } finally {
    await ctx.close();
  }
});

test('createAgentStore usa query parametrizzate su pool PG', async () => {
  const queries = [];
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('COUNT(*)')) {
        return { rows: [{ count: 1, total: 1 }] };
      }
      return { rows: [{ id: 1, name: 'Test', items: [] }] };
    },
    async connect() {
      return {
        async query(sql, params) {
          queries.push({ sql, params });
          return { rows: [{ id: 1, name: 'Pkg', items: [] }] };
        },
        release() {},
      };
    },
  };

  const store = createAgentStore(fakePool);
  await store.listQuotes({ limit: 10, offset: 0, needs_sync: true, q: "'; DROP TABLE quotes;--" });
  await store.updateProduct(1, { name: 'Updated', price_per_kg: 12 });
  await store.createCatering({ name: 'Menu', items: [{ product_id: 2, quantity: 3 }] });

  const qSql = queries.find((x) => x.sql.includes('FROM quotes'));
  assert.ok(qSql);
  assert.ok(qSql.params.includes("%'; DROP TABLE quotes;--%"));
  assert.equal(qSql.sql.includes('DROP TABLE'), false);
});
