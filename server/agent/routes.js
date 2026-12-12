import crypto from 'node:crypto';
import express from 'express';
import { createAuthMiddleware, requireScope, sendError } from './auth.js';
import {
  ValidationError,
  calculateQuoteTotal,
  isValidUuid,
  parsePositiveIntId,
  sanitizeQuoteItems,
  validateCateringListQuery,
  validateCateringPayload,
  validateEmptyObject,
  validateProductListQuery,
  validateProductPayload,
  validateQuoteListQuery,
  validateQuotePayload,
} from './validation.js';

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

function canonicalizeForHash(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForHash);
  }
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeForHash(value[key]);
    }
    return sorted;
  }
  return value;
}

function computeRequestHash(method, path, body) {
  const canonical = JSON.stringify({
    method: method.toUpperCase(),
    path,
    body: canonicalizeForHash(body ?? null),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function getRequestOrigin(req) {
  const rawProto = req.headers['x-forwarded-proto'];
  let proto = req.protocol || 'http';
  if (typeof rawProto === 'string' && rawProto.trim()) {
    const firstProto = rawProto.split(',')[0].trim().toLowerCase();
    if (firstProto === 'http' || firstProto === 'https') {
      proto = firstProto;
    }
  }

  const rawHost = req.headers['x-forwarded-host'] || req.get('host') || 'localhost';
  const host = String(rawHost).split(',')[0].trim();
  return `${proto}://${host}`;
}

export function formatDateItalian(dateVal) {
  if (!dateVal) return '';
  if (typeof dateVal === 'string') {
    const match = dateVal.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      if (dateVal.includes('T')) {
        const d = new Date(dateVal);
        if (!Number.isNaN(d.getTime())) {
          const day = String(d.getDate()).padStart(2, '0');
          const month = String(d.getMonth() + 1).padStart(2, '0');
          const year = d.getFullYear();
          return `${day}/${month}/${year}`;
        }
      }
      return `${match[3]}/${match[2]}/${match[1]}`;
    }
  }
  const d = new Date(dateVal);
  if (Number.isNaN(d.getTime())) return '';
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
}

function normalizeQuoteItems(items) {
  if (Array.isArray(items)) return sanitizeQuoteItems(items);
  if (typeof items === 'string') {
    try {
      const parsed = JSON.parse(items);
      return Array.isArray(parsed) ? sanitizeQuoteItems(parsed) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Costruisce share_text nel formato identico a QuoteManager.jsx (shareToOrderMaster).
 */
export function buildShareText(quote, origin) {
  let text = 'Riepilogo preventivo\n';
  if (quote.client_name) {
    text += `Nome: ${quote.client_name}\n`;
  }
  if (quote.event_date) {
    const itDate = formatDateItalian(quote.event_date);
    if (itDate) {
      text += `Data evento: ${itDate}\n`;
    }
  }
  text += 'Prodotti:\n';
  const itemsList = normalizeQuoteItems(quote.items);
  if (itemsList.length > 0) {
    for (const item of itemsList) {
      const qty = !item.hide_quantity
        ? `${parseFloat(item.quantity)} ${item.is_sold_by_piece ? 'pz' : 'kg'}`
        : '';
      text += `- ${item.name}${qty ? ` (${qty})` : ''}\n`;
    }
  }

  if (quote.total_price !== null && quote.total_price !== undefined && quote.total_price !== '') {
    text += `\nTotale: € ${Number(quote.total_price).toFixed(2)}\n`;
  }

  if (quote.notes) {
    text += `\nNote sul preventivo:\n${quote.notes}\n`;
  }

  text += `\nLink della pagina share: ${origin}/quote/${quote.id}`;
  text += `\n\n[MC-ID: ${quote.id}]`;
  return text;
}

export function formatQuoteResponse(quote, origin, extra = {}) {
  const items = normalizeQuoteItems(quote.items);
  const totalPrice =
    quote.total_price !== null && quote.total_price !== undefined ? Number(quote.total_price) : 0;

  return {
    ...quote,
    items,
    total_price: totalPrice,
    needs_sync: quote.needs_sync !== undefined ? Boolean(quote.needs_sync) : true,
    code: `[MC-ID: ${quote.id}]`,
    public_url: `${origin}/quote/${quote.id}`,
    share_text: buildShareText({ ...quote, items, total_price: totalPrice }, origin),
    ...extra,
  };
}

function withIdempotency(store, nowFn, handler) {
  return async function idempotentHandler(req, res, next) {
    try {
      const rawHeader = req.headers['idempotency-key'];
      if (rawHeader === undefined) {
        const result = await handler(req, res);
        return res.status(result.status).json(result.body);
      }

      if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0 || rawHeader.length > 255) {
        return sendError(
          res,
          422,
          'VALIDATION_ERROR',
          "L'header 'Idempotency-Key' deve essere una stringa non vuota (max 255 caratteri)."
        );
      }

      const idempotencyKey = rawHeader.trim();
      const requestPath = req.baseUrl ? `${req.baseUrl}${req.path}` : req.path;
      const requestHash = computeRequestHash(req.method, requestPath, req.body);

      const existing = await store.findIdempotencyKey(req.agentKey.id, idempotencyKey);
      if (existing) {
        const createdAtMs = new Date(existing.created_at).getTime();
        const isFresh = !Number.isNaN(createdAtMs) && nowFn() - createdAtMs < IDEMPOTENCY_TTL_MS;
        if (isFresh) {
          if (existing.request_hash !== requestHash) {
            return sendError(
              res,
              409,
              'IDEMPOTENCY_CONFLICT',
              'Idempotency-Key già utilizzata con una richiesta diversa.'
            );
          }
          res.setHeader('Idempotency-Replayed', 'true');
          return res.status(existing.response_status).json(existing.response_body);
        }
      }

      const result = await handler(req, res);
      if (result.status >= 200 && result.status < 300) {
        await store.saveIdempotencyKey({
          key_id: req.agentKey.id,
          idempotency_key: idempotencyKey,
          method: req.method.toUpperCase(),
          path: requestPath,
          request_hash: requestHash,
          response_status: result.status,
          response_body: result.body,
        });
      }
      return res.status(result.status).json(result.body);
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Crea il router /api/agent con autenticazione Bearer, scope granulari,
 * validazione strict, idempotenza POST e audit log.
 */
export function createAgentRouter({
  store,
  rateLimitWindowMs = 60_000,
  rateLimitMax = 120,
  now = Date.now,
} = {}) {
  const router = express.Router();
  const authMiddleware = createAuthMiddleware(store, {
    rateLimitWindowMs,
    rateLimitMax,
    now,
  });

  router.use(authMiddleware);

  // Informazioni chiave autenticata
  router.get('/me', (req, res) => {
    res.json({
      name: req.agentKey.name,
      scopes: req.agentKey.scopes,
      key_prefix: req.agentKey.key_prefix,
      created_at: req.agentKey.created_at,
    });
  });

  // ==========================================================================
  // QUOTES
  // ==========================================================================
  router.get('/quotes', requireScope('quotes:read'), async (req, res, next) => {
    try {
      const filters = validateQuoteListQuery(req.query);
      const { rows, total } = await store.listQuotes(filters);
      const origin = getRequestOrigin(req);
      res.json({
        quotes: rows.map((q) => formatQuoteResponse(q, origin)),
        pagination: {
          limit: filters.limit,
          offset: filters.offset,
          total,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/quotes/:id', requireScope('quotes:read'), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        return sendError(res, 404, 'NOT_FOUND', 'Preventivo non trovato.');
      }
      const quote = await store.getQuoteById(id);
      if (!quote) {
        return sendError(res, 404, 'NOT_FOUND', 'Preventivo non trovato.');
      }
      return res.json(formatQuoteResponse(quote, getRequestOrigin(req)));
    } catch (err) {
      return next(err);
    }
  });

  router.post(
    '/quotes',
    requireScope('quotes:write'),
    withIdempotency(store, now, async (req) => {
      const payload = validateQuotePayload(req.body, { partial: false });
      const serverTotal = calculateQuoteTotal(payload.items);
      const totalRecalculated =
        payload.total_price !== undefined && Math.abs(payload.total_price - serverTotal) > 0.01;

      const created = await store.createQuote({
        ...payload,
        total_price: serverTotal,
      });

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'create',
        resource: 'quote',
        resource_id: created.id,
        details: {
          items_count: payload.items.length,
          total_price: serverTotal,
          total_recalculated: totalRecalculated,
        },
      });

      return {
        status: 201,
        body: formatQuoteResponse(created, getRequestOrigin(req), {
          total_recalculated: totalRecalculated,
        }),
      };
    })
  );

  router.patch('/quotes/:id', requireScope('quotes:write'), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        return sendError(res, 404, 'NOT_FOUND', 'Preventivo non trovato.');
      }

      const patch = validateQuotePayload(req.body, { partial: true });
      const existing = await store.getQuoteById(id);
      if (!existing) {
        return sendError(res, 404, 'NOT_FOUND', 'Preventivo non trovato.');
      }

      const mergedItems =
        patch.items !== undefined ? patch.items : normalizeQuoteItems(existing.items);

      let finalTotal = Number(existing.total_price) || 0;
      let totalRecalculated = false;
      if (patch.items !== undefined || patch.total_price !== undefined) {
        const serverTotal = calculateQuoteTotal(mergedItems);
        if (patch.total_price !== undefined && Math.abs(patch.total_price - serverTotal) > 0.01) {
          totalRecalculated = true;
        }
        finalTotal = serverTotal;
      }

      const mergedData = {
        items: mergedItems,
        total_price: finalTotal,
        is_gluten_free:
          patch.is_gluten_free !== undefined ? patch.is_gluten_free : Boolean(existing.is_gluten_free),
        is_lactose_free:
          patch.is_lactose_free !== undefined ? patch.is_lactose_free : Boolean(existing.is_lactose_free),
        is_vegetarian:
          patch.is_vegetarian !== undefined ? patch.is_vegetarian : Boolean(existing.is_vegetarian),
        is_vegan: patch.is_vegan !== undefined ? patch.is_vegan : Boolean(existing.is_vegan),
        is_traditional:
          patch.is_traditional !== undefined ? patch.is_traditional : Boolean(existing.is_traditional),
        notes: patch.notes !== undefined ? patch.notes : existing.notes,
        menu_notes: patch.menu_notes !== undefined ? patch.menu_notes : existing.menu_notes,
        event_date: patch.event_date !== undefined ? patch.event_date : existing.event_date,
        client_name: patch.client_name !== undefined ? patch.client_name : existing.client_name,
      };

      const updated = await store.updateQuote(id, mergedData);

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'update',
        resource: 'quote',
        resource_id: id,
        details: {
          updated_fields: Object.keys(patch),
          total_price: finalTotal,
          total_recalculated: totalRecalculated,
        },
      });

      return res.json(
        formatQuoteResponse(updated, getRequestOrigin(req), {
          total_recalculated: totalRecalculated,
        })
      );
    } catch (err) {
      return next(err);
    }
  });

  router.delete('/quotes/:id', requireScope('quotes:delete'), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        return sendError(res, 404, 'NOT_FOUND', 'Preventivo non trovato.');
      }

      const deleted = await store.deleteQuote(id);
      if (!deleted) {
        return sendError(res, 404, 'NOT_FOUND', 'Preventivo non trovato.');
      }

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'delete',
        resource: 'quote',
        resource_id: id,
      });

      return res.json({ deleted: true, id: deleted.id });
    } catch (err) {
      return next(err);
    }
  });

  router.post(
    '/quotes/:id/mark-synced',
    requireScope('quotes:write'),
    withIdempotency(store, now, async (req) => {
      validateEmptyObject(req.body);
      const { id } = req.params;
      if (!isValidUuid(id)) {
        return {
          status: 404,
          body: { error: { code: 'NOT_FOUND', message: 'Preventivo non trovato.' } },
        };
      }

      const updated = await store.markQuoteSynced(id);
      if (!updated) {
        return {
          status: 404,
          body: { error: { code: 'NOT_FOUND', message: 'Preventivo non trovato.' } },
        };
      }

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'mark_synced',
        resource: 'quote',
        resource_id: id,
        details: { needs_sync: false },
      });

      return {
        status: 200,
        body: formatQuoteResponse(updated, getRequestOrigin(req)),
      };
    })
  );

  // ==========================================================================
  // PRODUCTS
  // ==========================================================================
  router.get('/products', requireScope('products:read'), async (req, res, next) => {
    try {
      const filters = validateProductListQuery(req.query);
      const { rows, total } = await store.listProducts(filters);
      res.json({
        products: rows,
        pagination: {
          limit: filters.limit,
          offset: filters.offset,
          total,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/products/:id', requireScope('products:read'), async (req, res, next) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) {
        return sendError(res, 404, 'NOT_FOUND', 'Prodotto non trovato.');
      }
      const product = await store.getProductById(id);
      if (!product) {
        return sendError(res, 404, 'NOT_FOUND', 'Prodotto non trovato.');
      }
      return res.json(product);
    } catch (err) {
      return next(err);
    }
  });

  router.post(
    '/products',
    requireScope('products:write'),
    withIdempotency(store, now, async (req) => {
      const payload = validateProductPayload(req.body, { partial: false });
      const created = await store.createProduct(payload);

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'create',
        resource: 'product',
        resource_id: created.id,
        details: { name: created.name },
      });

      return { status: 201, body: created };
    })
  );

  const handleUpdateProduct = (partial) => async (req, res, next) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) {
        return sendError(res, 404, 'NOT_FOUND', 'Prodotto non trovato.');
      }
      const payload = validateProductPayload(req.body, { partial });
      const updated = await store.updateProduct(id, payload);
      if (!updated) {
        return sendError(res, 404, 'NOT_FOUND', 'Prodotto non trovato.');
      }

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'update',
        resource: 'product',
        resource_id: id,
        details: { updated_fields: Object.keys(payload) },
      });

      return res.json(updated);
    } catch (err) {
      return next(err);
    }
  };

  router.patch('/products/:id', requireScope('products:write'), handleUpdateProduct(true));
  router.put('/products/:id', requireScope('products:write'), handleUpdateProduct(false));

  router.delete('/products/:id', requireScope('products:delete'), async (req, res, next) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) {
        return sendError(res, 404, 'NOT_FOUND', 'Prodotto non trovato.');
      }
      const deleted = await store.deleteProduct(id);
      if (!deleted) {
        return sendError(res, 404, 'NOT_FOUND', 'Prodotto non trovato.');
      }

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'delete',
        resource: 'product',
        resource_id: id,
      });

      return res.json({ deleted: true, id: deleted.id });
    } catch (err) {
      return next(err);
    }
  });

  // ==========================================================================
  // CATERINGS (PACKAGES)
  // ==========================================================================
  router.get('/caterings', requireScope('caterings:read'), async (req, res, next) => {
    try {
      const filters = validateCateringListQuery(req.query);
      const { rows, total } = await store.listCaterings(filters);
      res.json({
        caterings: rows,
        pagination: {
          limit: filters.limit,
          offset: filters.offset,
          total,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/caterings/:id', requireScope('caterings:read'), async (req, res, next) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) {
        return sendError(res, 404, 'NOT_FOUND', 'Pacchetto catering non trovato.');
      }
      const catering = await store.getCateringById(id);
      if (!catering) {
        return sendError(res, 404, 'NOT_FOUND', 'Pacchetto catering non trovato.');
      }
      return res.json(catering);
    } catch (err) {
      return next(err);
    }
  });

  router.post(
    '/caterings',
    requireScope('caterings:write'),
    withIdempotency(store, now, async (req) => {
      const payload = validateCateringPayload(req.body, { partial: false });
      const created = await store.createCatering(payload);

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'create',
        resource: 'catering',
        resource_id: created.id,
        details: { name: created.name, items_count: (payload.items || []).length },
      });

      return { status: 201, body: created };
    })
  );

  const handleUpdateCatering = (partial) => async (req, res, next) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) {
        return sendError(res, 404, 'NOT_FOUND', 'Pacchetto catering non trovato.');
      }
      const payload = validateCateringPayload(req.body, { partial });
      const updated = await store.updateCatering(id, payload);
      if (!updated) {
        return sendError(res, 404, 'NOT_FOUND', 'Pacchetto catering non trovato.');
      }

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'update',
        resource: 'catering',
        resource_id: id,
        details: { updated_fields: Object.keys(payload) },
      });

      return res.json(updated);
    } catch (err) {
      return next(err);
    }
  };

  router.patch('/caterings/:id', requireScope('caterings:write'), handleUpdateCatering(true));
  router.put('/caterings/:id', requireScope('caterings:write'), handleUpdateCatering(false));

  router.delete('/caterings/:id', requireScope('caterings:delete'), async (req, res, next) => {
    try {
      const id = parsePositiveIntId(req.params.id);
      if (!id) {
        return sendError(res, 404, 'NOT_FOUND', 'Pacchetto catering non trovato.');
      }
      const deleted = await store.deleteCatering(id);
      if (!deleted) {
        return sendError(res, 404, 'NOT_FOUND', 'Pacchetto catering non trovato.');
      }

      await store.writeAuditLog({
        key_id: req.agentKey.id,
        action: 'delete',
        resource: 'catering',
        resource_id: id,
      });

      return res.json({ deleted: true, id: deleted.id });
    } catch (err) {
      return next(err);
    }
  });

  // Fallback 404 per qualsiasi altra rotta sotto /api/agent/*
  router.use((req, res) => {
    return sendError(res, 404, 'NOT_FOUND', 'Endpoint agent non trovato.');
  });

  // Error handler uniforme per il router agent
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err instanceof ValidationError) {
      return sendError(res, 422, err.code, err.message, err.details);
    }
    if (err && err.type === 'entity.parse.failed') {
      return sendError(res, 400, 'INVALID_JSON', 'Corpo della richiesta JSON non valido.');
    }
    if (err && err.code === '23503') {
      return sendError(res, 422, 'VALIDATION_ERROR', 'Riferimento a risorsa inesistente (product_id).');
    }
    console.error('[Agent API Error]', err);
    return sendError(res, 500, 'INTERNAL_ERROR', 'Errore interno del server.');
  });

  return router;
}
