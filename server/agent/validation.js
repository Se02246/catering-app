import { VALID_SCOPES } from './auth.js';

export class ValidationError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = 'ValidationError';
    this.status = 422;
    this.code = 'VALIDATION_ERROR';
    this.details = details;
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_YYYY_MM_DD_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
const MAX_ARRAY_ITEMS = 200;

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function parsePositiveIntId(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && POSITIVE_INT_REGEX.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ensurePlainObject(value, label = 'body') {
  if (!isPlainObject(value)) {
    throw new ValidationError(`Il campo '${label}' deve essere un oggetto JSON valido.`, [
      { field: label, message: 'Deve essere un oggetto JSON' },
    ]);
  }
  return value;
}

function rejectUnknownKeys(obj, allowedSet, prefix = '') {
  const unknown = [];
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      unknown.push({
        field: prefix ? `${prefix}.${key}` : key,
        message: `Campo sconosciuto non consentito: '${key}'`,
      });
    }
  }
  if (unknown.length > 0) {
    throw new ValidationError(
      `Campi sconosciuti non consentiti: ${unknown.map((u) => u.field).join(', ')}`,
      unknown
    );
  }
}

function parseOptionalString(value, field, { maxLength = 2000, allowNull = true, nonEmpty = false } = {}) {
  if (value === undefined) return undefined;
  if (value === null) {
    if (allowNull) return null;
    throw new ValidationError(`Il campo '${field}' non può essere null.`, [
      { field, message: 'Non può essere null' },
    ]);
  }
  if (typeof value !== 'string') {
    throw new ValidationError(`Il campo '${field}' deve essere una stringa.`, [
      { field, message: 'Deve essere una stringa' },
    ]);
  }
  if (nonEmpty && value.trim().length === 0) {
    throw new ValidationError(`Il campo '${field}' non può essere vuoto.`, [
      { field, message: 'Non può essere vuoto' },
    ]);
  }
  if (value.length > maxLength) {
    throw new ValidationError(`Il campo '${field}' supera la lunghezza massima (${maxLength}).`, [
      { field, message: `Lunghezza massima ${maxLength} caratteri` },
    ]);
  }
  return nonEmpty ? value.trim() : value;
}

function parseBoolean(value, field, { allowNull = false } = {}) {
  if (value === undefined) return undefined;
  if (value === null) {
    if (allowNull) return null;
    throw new ValidationError(`Il campo '${field}' deve essere un booleano.`, [
      { field, message: 'Deve essere true o false' },
    ]);
  }
  if (typeof value !== 'boolean') {
    throw new ValidationError(`Il campo '${field}' deve essere un booleano.`, [
      { field, message: 'Deve essere true o false' },
    ]);
  }
  return value;
}

function parseFiniteNumber(value, field, { min = 0, max = 1_000_000, exclusiveMin = false, allowNull = false, integer = false } = {}) {
  if (value === undefined) return undefined;
  if (value === null) {
    if (allowNull) return null;
    throw new ValidationError(`Il campo '${field}' deve essere un numero.`, [
      { field, message: 'Non può essere null' },
    ]);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError(`Il campo '${field}' deve essere un numero finito.`, [
      { field, message: 'Deve essere un numero finito' },
    ]);
  }
  if (integer && !Number.isInteger(value)) {
    throw new ValidationError(`Il campo '${field}' deve essere un numero intero.`, [
      { field, message: 'Deve essere un numero intero' },
    ]);
  }
  if (exclusiveMin ? value <= min : value < min) {
    const cmp = exclusiveMin ? `maggiore di ${min}` : `maggiore o uguale a ${min}`;
    throw new ValidationError(`Il campo '${field}' deve essere ${cmp}.`, [
      { field, message: `Deve essere ${cmp}` },
    ]);
  }
  if (value > max) {
    throw new ValidationError(`Il campo '${field}' non può superare ${max}.`, [
      { field, message: `Massimo consentito ${max}` },
    ]);
  }
  return value;
}

function isValidCalendarDate(ymd) {
  if (!DATE_YYYY_MM_DD_REGEX.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseDateYmd(value, field, { allowNull = true } = {}) {
  if (value === undefined) return undefined;
  if (value === null) {
    if (allowNull) return null;
    throw new ValidationError(`Il campo '${field}' non può essere null.`, [
      { field, message: 'Non può essere null' },
    ]);
  }
  if (typeof value !== 'string' || !isValidCalendarDate(value)) {
    throw new ValidationError(`Il campo '${field}' deve essere una data valida nel formato YYYY-MM-DD.`, [
      { field, message: 'Formato richiesto YYYY-MM-DD' },
    ]);
  }
  return value;
}

function parseTimestampIso(value, field, { allowNull = true } = {}) {
  if (value === undefined) return undefined;
  if (value === null) {
    if (allowNull) return null;
    throw new ValidationError(`Il campo '${field}' non può essere null.`, [
      { field, message: 'Non può essere null' },
    ]);
  }
  if (typeof value !== 'string' || value.trim() === '' || Number.isNaN(Date.parse(value))) {
    throw new ValidationError(`Il campo '${field}' deve essere un timestamp ISO valido.`, [
      { field, message: 'Timestamp ISO non valido' },
    ]);
  }
  return value;
}

function parseImagesArray(value, field, { maxItems = 20 } = {}) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value)) {
    throw new ValidationError(`Il campo '${field}' deve essere un array di stringhe.`, [
      { field, message: 'Deve essere un array' },
    ]);
  }
  if (value.length > maxItems) {
    throw new ValidationError(`Il campo '${field}' può contenere al massimo ${maxItems} elementi.`, [
      { field, message: `Massimo ${maxItems} immagini` },
    ]);
  }
  return value.map((entry, idx) => {
    if (typeof entry !== 'string' || entry.length > 2048) {
      throw new ValidationError(`Elemento non valido in '${field}[${idx}]'.`, [
        { field: `${field}[${idx}]`, message: 'Deve essere una stringa (max 2048 caratteri)' },
      ]);
    }
    return entry;
  });
}

function parsePaginationAndBoolQuery(query, allowedKeys, { hasDateRange = false, hasNeedsSync = false, hasIsVisible = false } = {}) {
  const obj = ensurePlainObject(query || {}, 'query');
  rejectUnknownKeys(obj, allowedKeys, 'query');

  const result = {
    limit: 50,
    offset: 0,
  };

  if (obj.limit !== undefined) {
    if (typeof obj.limit !== 'string' || !/^\d+$/.test(obj.limit)) {
      throw new ValidationError("Il parametro 'limit' deve essere un intero tra 1 e 100.", [
        { field: 'limit', message: 'Deve essere un intero tra 1 e 100' },
      ]);
    }
    const n = Number(obj.limit);
    if (n < 1 || n > 100) {
      throw new ValidationError("Il parametro 'limit' deve essere compreso tra 1 e 100.", [
        { field: 'limit', message: 'Intervallo consentito 1..100' },
      ]);
    }
    result.limit = n;
  }

  if (obj.offset !== undefined) {
    if (typeof obj.offset !== 'string' || !/^\d+$/.test(obj.offset)) {
      throw new ValidationError("Il parametro 'offset' deve essere un intero >= 0.", [
        { field: 'offset', message: 'Deve essere un intero >= 0' },
      ]);
    }
    const n = Number(obj.offset);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new ValidationError("Il parametro 'offset' non è valido.", [
        { field: 'offset', message: 'Deve essere >= 0' },
      ]);
    }
    result.offset = n;
  }

  if (obj.q !== undefined) {
    if (typeof obj.q !== 'string' || obj.q.length > 200) {
      throw new ValidationError("Il parametro 'q' deve essere una stringa (max 200 caratteri).", [
        { field: 'q', message: 'Stringa max 200 caratteri' },
      ]);
    }
    const trimmed = obj.q.trim();
    if (trimmed) result.q = trimmed;
  }

  if (hasNeedsSync && obj.needs_sync !== undefined) {
    if (obj.needs_sync !== 'true' && obj.needs_sync !== 'false') {
      throw new ValidationError("Il parametro 'needs_sync' deve essere 'true' o 'false'.", [
        { field: 'needs_sync', message: "Valori ammessi: 'true' o 'false'" },
      ]);
    }
    result.needs_sync = obj.needs_sync === 'true';
  }

  if (hasIsVisible && obj.is_visible !== undefined) {
    if (obj.is_visible !== 'true' && obj.is_visible !== 'false') {
      throw new ValidationError("Il parametro 'is_visible' deve essere 'true' o 'false'.", [
        { field: 'is_visible', message: "Valori ammessi: 'true' o 'false'" },
      ]);
    }
    result.is_visible = obj.is_visible === 'true';
  }

  if (hasDateRange) {
    if (obj.event_date_from !== undefined) {
      result.event_date_from = parseDateYmd(obj.event_date_from, 'event_date_from', { allowNull: false });
    }
    if (obj.event_date_to !== undefined) {
      result.event_date_to = parseDateYmd(obj.event_date_to, 'event_date_to', { allowNull: false });
    }
    if (result.event_date_from && result.event_date_to && result.event_date_from > result.event_date_to) {
      throw new ValidationError("'event_date_from' non può essere successivo a 'event_date_to'.", [
        { field: 'event_date_from', message: 'Deve essere <= event_date_to' },
      ]);
    }
  }

  return result;
}

// ============================================================================
// QUOTES
// ============================================================================

const QUOTE_ALLOWED_KEYS = new Set([
  'items',
  'total_price',
  'is_gluten_free',
  'is_lactose_free',
  'is_vegetarian',
  'is_vegan',
  'is_traditional',
  'notes',
  'menu_notes',
  'event_date',
  'client_name',
]);

const QUOTE_ITEM_ALLOWED_KEYS = new Set([
  'id',
  'product_id',
  'instanceId',
  'name',
  'description',
  'menu_description',
  'quantity',
  'is_sold_by_piece',
  'price_per_kg',
  'price_per_piece',
  'pieces_per_kg',
  'show_servings',
  'servings_per_unit',
  'image_url',
  'images',
  'is_gluten_free',
  'is_lactose_free',
  'is_vegetarian',
  'is_vegan',
  'is_traditional',
  'is_savory',
  'is_sweet',
  'hide_quantity',
  'hide_unit_price',
  'hide_in_menu',
  'is_packaging',
  'is_delivery',
  'notes',
]);

const QUOTE_LIST_QUERY_KEYS = new Set([
  'limit',
  'offset',
  'needs_sync',
  'q',
  'event_date_from',
  'event_date_to',
]);

/**
 * Replica esattamente sanitizeQuoteItems di server/routes/quotes.js (righe 301-317).
 */
export function sanitizeQuoteItems(items) {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const isPkgOrDel =
      item.is_packaging ||
      item.is_delivery ||
      item.id === 'imballaggio_service' ||
      item.id === 'consegna_service' ||
      (typeof item.name === 'string' &&
        (item.name.trim().toLowerCase() === 'imballaggio' ||
          item.name.trim().toLowerCase() === 'consegna'));
    if (isPkgOrDel) {
      return {
        ...item,
        hide_quantity: true,
        hide_unit_price: true,
      };
    }
    return item;
  });
}

/**
 * Calcola il totale del preventivo lato server con la stessa formula di QuoteManager.jsx:
 * per ogni item somma (is_sold_by_piece ? price_per_piece : price_per_kg) * quantity,
 * arrotondato a 2 decimali.
 */
export function calculateQuoteTotal(items) {
  if (!Array.isArray(items)) return 0;
  const raw = items.reduce((sum, item) => {
    const qty = Number(item?.quantity) || 0;
    const unitPrice = item?.is_sold_by_piece
      ? (Number(item?.price_per_piece) || 0)
      : (Number(item?.price_per_kg) || 0);
    return sum + unitPrice * qty;
  }, 0);
  return Math.round(raw * 100) / 100;
}

function validateQuoteItem(rawItem, index) {
  const prefix = `items[${index}]`;
  const item = ensurePlainObject(rawItem, prefix);
  rejectUnknownKeys(item, QUOTE_ITEM_ALLOWED_KEYS, prefix);

  const name = parseOptionalString(item.name, `${prefix}.name`, {
    maxLength: 200,
    allowNull: false,
    nonEmpty: true,
  });
  if (name === undefined) {
    throw new ValidationError(`Il campo '${prefix}.name' è obbligatorio.`, [
      { field: `${prefix}.name`, message: 'Campo obbligatorio' },
    ]);
  }

  const quantity = parseFiniteNumber(item.quantity, `${prefix}.quantity`, {
    min: 0,
    max: 100_000,
    exclusiveMin: true,
    allowNull: false,
  });
  if (quantity === undefined) {
    throw new ValidationError(`Il campo '${prefix}.quantity' è obbligatorio.`, [
      { field: `${prefix}.quantity`, message: 'Campo obbligatorio' },
    ]);
  }

  const validated = { name, quantity };

  if (item.id !== undefined) {
    if (
      item.id !== null &&
      typeof item.id !== 'string' &&
      !(typeof item.id === 'number' && Number.isInteger(item.id) && item.id > 0)
    ) {
      throw new ValidationError(`Il campo '${prefix}.id' non è valido.`, [
        { field: `${prefix}.id`, message: 'Deve essere un intero positivo o una stringa' },
      ]);
    }
    if (typeof item.id === 'string' && item.id.length > 120) {
      throw new ValidationError(`Il campo '${prefix}.id' è troppo lungo.`, [
        { field: `${prefix}.id`, message: 'Massimo 120 caratteri' },
      ]);
    }
    validated.id = item.id;
  }

  if (item.product_id !== undefined) {
    if (item.product_id === null) {
      validated.product_id = null;
    } else {
      const pid = parsePositiveIntId(item.product_id);
      if (!pid || typeof item.product_id !== 'number') {
        throw new ValidationError(`Il campo '${prefix}.product_id' deve essere un intero positivo.`, [
          { field: `${prefix}.product_id`, message: 'Deve essere un intero positivo' },
        ]);
      }
      validated.product_id = pid;
    }
  }

  const assignIfDefined = (key, val) => {
    if (val !== undefined) validated[key] = val;
  };

  assignIfDefined('instanceId', parseOptionalString(item.instanceId, `${prefix}.instanceId`, { maxLength: 120 }));
  assignIfDefined('description', parseOptionalString(item.description, `${prefix}.description`, { maxLength: 5000 }));
  assignIfDefined('menu_description', parseOptionalString(item.menu_description, `${prefix}.menu_description`, { maxLength: 5000 }));
  assignIfDefined('is_sold_by_piece', parseBoolean(item.is_sold_by_piece, `${prefix}.is_sold_by_piece`));
  assignIfDefined('price_per_kg', parseFiniteNumber(item.price_per_kg, `${prefix}.price_per_kg`, { min: 0, allowNull: true }));
  assignIfDefined('price_per_piece', parseFiniteNumber(item.price_per_piece, `${prefix}.price_per_piece`, { min: 0, allowNull: true }));
  assignIfDefined('pieces_per_kg', parseFiniteNumber(item.pieces_per_kg, `${prefix}.pieces_per_kg`, { min: 0, allowNull: true }));
  assignIfDefined('show_servings', parseBoolean(item.show_servings, `${prefix}.show_servings`));
  assignIfDefined('servings_per_unit', parseFiniteNumber(item.servings_per_unit, `${prefix}.servings_per_unit`, { min: 0, allowNull: true }));
  assignIfDefined('image_url', parseOptionalString(item.image_url, `${prefix}.image_url`, { maxLength: 2048 }));
  assignIfDefined('images', parseImagesArray(item.images, `${prefix}.images`));
  assignIfDefined('is_gluten_free', parseBoolean(item.is_gluten_free, `${prefix}.is_gluten_free`));
  assignIfDefined('is_lactose_free', parseBoolean(item.is_lactose_free, `${prefix}.is_lactose_free`));
  assignIfDefined('is_vegetarian', parseBoolean(item.is_vegetarian, `${prefix}.is_vegetarian`));
  assignIfDefined('is_vegan', parseBoolean(item.is_vegan, `${prefix}.is_vegan`));
  assignIfDefined('is_traditional', parseBoolean(item.is_traditional, `${prefix}.is_traditional`));
  assignIfDefined('is_savory', parseBoolean(item.is_savory, `${prefix}.is_savory`));
  assignIfDefined('is_sweet', parseBoolean(item.is_sweet, `${prefix}.is_sweet`));
  assignIfDefined('hide_quantity', parseBoolean(item.hide_quantity, `${prefix}.hide_quantity`));
  assignIfDefined('hide_unit_price', parseBoolean(item.hide_unit_price, `${prefix}.hide_unit_price`));
  assignIfDefined('hide_in_menu', parseBoolean(item.hide_in_menu, `${prefix}.hide_in_menu`));
  assignIfDefined('is_packaging', parseBoolean(item.is_packaging, `${prefix}.is_packaging`));
  assignIfDefined('is_delivery', parseBoolean(item.is_delivery, `${prefix}.is_delivery`));
  assignIfDefined('notes', parseOptionalString(item.notes, `${prefix}.notes`, { maxLength: 2000 }));

  return validated;
}

export function validateQuotePayload(body, { partial = false } = {}) {
  const obj = ensurePlainObject(body, 'body');
  rejectUnknownKeys(obj, QUOTE_ALLOWED_KEYS);

  const keys = Object.keys(obj);
  if (partial && keys.length === 0) {
    throw new ValidationError('Almeno un campo da aggiornare è obbligatorio.', [
      { field: 'body', message: 'Oggetto vuoto non consentito' },
    ]);
  }

  const out = {};

  if (!partial || obj.items !== undefined) {
    if (!Array.isArray(obj.items)) {
      throw new ValidationError("Il campo 'items' è obbligatorio e deve essere un array.", [
        { field: 'items', message: 'Deve essere un array' },
      ]);
    }
    if (obj.items.length > MAX_ARRAY_ITEMS) {
      throw new ValidationError(`Il campo 'items' può contenere al massimo ${MAX_ARRAY_ITEMS} elementi.`, [
        { field: 'items', message: `Massimo ${MAX_ARRAY_ITEMS} elementi` },
      ]);
    }
    out.items = sanitizeQuoteItems(obj.items.map((it, idx) => validateQuoteItem(it, idx)));
  }

  if (obj.total_price !== undefined) {
    out.total_price = parseFiniteNumber(obj.total_price, 'total_price', { min: 0, allowNull: false });
  }

  const assignIfDefined = (key, val) => {
    if (val !== undefined) out[key] = val;
  };

  assignIfDefined('is_gluten_free', parseBoolean(obj.is_gluten_free, 'is_gluten_free'));
  assignIfDefined('is_lactose_free', parseBoolean(obj.is_lactose_free, 'is_lactose_free'));
  assignIfDefined('is_vegetarian', parseBoolean(obj.is_vegetarian, 'is_vegetarian'));
  assignIfDefined('is_vegan', parseBoolean(obj.is_vegan, 'is_vegan'));
  assignIfDefined('is_traditional', parseBoolean(obj.is_traditional, 'is_traditional'));
  assignIfDefined('notes', parseOptionalString(obj.notes, 'notes', { maxLength: 10000 }));
  assignIfDefined('menu_notes', parseOptionalString(obj.menu_notes, 'menu_notes', { maxLength: 10000 }));
  assignIfDefined('event_date', parseDateYmd(obj.event_date, 'event_date', { allowNull: true }));
  assignIfDefined('client_name', parseOptionalString(obj.client_name, 'client_name', { maxLength: 200 }));

  return out;
}

export function validateQuoteListQuery(query) {
  return parsePaginationAndBoolQuery(query, QUOTE_LIST_QUERY_KEYS, {
    hasDateRange: true,
    hasNeedsSync: true,
  });
}

// ============================================================================
// PRODUCTS
// ============================================================================

const PRODUCT_ALLOWED_KEYS = new Set([
  'name',
  'description',
  'menu_description',
  'price_per_kg',
  'price_per_piece',
  'pieces_per_kg',
  'min_order_quantity',
  'order_increment',
  'max_order_quantity',
  'show_servings',
  'servings_per_unit',
  'image_url',
  'images',
  'is_visible',
  'hide_at',
  'allow_multiple',
  'is_gluten_free',
  'is_lactose_free',
  'is_vegetarian',
  'is_vegan',
  'is_traditional',
  'is_savory',
  'is_sweet',
  'is_sold_by_piece',
  'hide_quantity',
  'hide_unit_price',
  'hide_in_menu',
  'hide_from_quotes',
]);

const PRODUCT_LIST_QUERY_KEYS = new Set(['limit', 'offset', 'q', 'is_visible']);

export function validateProductPayload(body, { partial = false } = {}) {
  const obj = ensurePlainObject(body, 'body');
  rejectUnknownKeys(obj, PRODUCT_ALLOWED_KEYS);

  if (partial && Object.keys(obj).length === 0) {
    throw new ValidationError('Almeno un campo da aggiornare è obbligatorio.', [
      { field: 'body', message: 'Oggetto vuoto non consentito' },
    ]);
  }

  const out = {};

  if (!partial || obj.name !== undefined) {
    const name = parseOptionalString(obj.name, 'name', {
      maxLength: 100,
      allowNull: false,
      nonEmpty: true,
    });
    if (name === undefined) {
      throw new ValidationError("Il campo 'name' è obbligatorio.", [
        { field: 'name', message: 'Campo obbligatorio' },
      ]);
    }
    out.name = name;
  }

  const isSoldByPiece = parseBoolean(obj.is_sold_by_piece, 'is_sold_by_piece');
  if (isSoldByPiece !== undefined) out.is_sold_by_piece = isSoldByPiece;

  const pricePerPiece = parseFiniteNumber(obj.price_per_piece, 'price_per_piece', { min: 0, allowNull: true });
  if (pricePerPiece !== undefined) out.price_per_piece = pricePerPiece;

  if (!partial || obj.price_per_kg !== undefined) {
    if (obj.price_per_kg === undefined) {
      if (isSoldByPiece === true && typeof pricePerPiece === 'number') {
        out.price_per_kg = 0;
      } else {
        throw new ValidationError("Il campo 'price_per_kg' è obbligatorio.", [
          { field: 'price_per_kg', message: 'Campo obbligatorio (numero >= 0)' },
        ]);
      }
    } else {
      out.price_per_kg = parseFiniteNumber(obj.price_per_kg, 'price_per_kg', { min: 0, allowNull: false });
    }
  }

  const assignIfDefined = (key, val) => {
    if (val !== undefined) out[key] = val;
  };

  assignIfDefined('description', parseOptionalString(obj.description, 'description', { maxLength: 5000 }));
  assignIfDefined('menu_description', parseOptionalString(obj.menu_description, 'menu_description', { maxLength: 5000 }));
  assignIfDefined('pieces_per_kg', parseFiniteNumber(obj.pieces_per_kg, 'pieces_per_kg', { min: 0, allowNull: true }));
  assignIfDefined('min_order_quantity', parseFiniteNumber(obj.min_order_quantity, 'min_order_quantity', { min: 0, exclusiveMin: true, allowNull: true }));
  assignIfDefined('order_increment', parseFiniteNumber(obj.order_increment, 'order_increment', { min: 0, exclusiveMin: true, allowNull: true }));
  assignIfDefined('max_order_quantity', parseFiniteNumber(obj.max_order_quantity, 'max_order_quantity', { min: 0, exclusiveMin: true, allowNull: true }));
  assignIfDefined('show_servings', parseBoolean(obj.show_servings, 'show_servings'));
  assignIfDefined('servings_per_unit', parseFiniteNumber(obj.servings_per_unit, 'servings_per_unit', { min: 0, allowNull: true }));
  assignIfDefined('image_url', parseOptionalString(obj.image_url, 'image_url', { maxLength: 2048 }));
  assignIfDefined('images', parseImagesArray(obj.images, 'images'));
  assignIfDefined('is_visible', parseBoolean(obj.is_visible, 'is_visible'));
  assignIfDefined('hide_at', parseTimestampIso(obj.hide_at, 'hide_at', { allowNull: true }));
  assignIfDefined('allow_multiple', parseBoolean(obj.allow_multiple, 'allow_multiple'));
  assignIfDefined('is_gluten_free', parseBoolean(obj.is_gluten_free, 'is_gluten_free'));
  assignIfDefined('is_lactose_free', parseBoolean(obj.is_lactose_free, 'is_lactose_free'));
  assignIfDefined('is_vegetarian', parseBoolean(obj.is_vegetarian, 'is_vegetarian'));
  assignIfDefined('is_vegan', parseBoolean(obj.is_vegan, 'is_vegan'));
  assignIfDefined('is_traditional', parseBoolean(obj.is_traditional, 'is_traditional'));
  assignIfDefined('is_savory', parseBoolean(obj.is_savory, 'is_savory'));
  assignIfDefined('is_sweet', parseBoolean(obj.is_sweet, 'is_sweet'));
  assignIfDefined('hide_quantity', parseBoolean(obj.hide_quantity, 'hide_quantity'));
  assignIfDefined('hide_unit_price', parseBoolean(obj.hide_unit_price, 'hide_unit_price'));
  assignIfDefined('hide_in_menu', parseBoolean(obj.hide_in_menu, 'hide_in_menu'));
  assignIfDefined('hide_from_quotes', parseBoolean(obj.hide_from_quotes, 'hide_from_quotes'));

  return out;
}

export function validateProductListQuery(query) {
  return parsePaginationAndBoolQuery(query, PRODUCT_LIST_QUERY_KEYS, { hasIsVisible: true });
}

// ============================================================================
// CATERINGS
// ============================================================================

const CATERING_ALLOWED_KEYS = new Set([
  'name',
  'description',
  'total_price',
  'discount_percentage',
  'image_url',
  'images',
  'is_gluten_free',
  'is_lactose_free',
  'is_vegetarian',
  'is_vegan',
  'is_traditional',
  'is_visible',
  'hide_at',
  'sort_order',
  'items',
]);

const CATERING_ITEM_ALLOWED_KEYS = new Set([
  'product_id',
  'quantity',
  'name',
  'description',
  'image_url',
  'is_sold_by_piece',
  'price_per_kg',
  'price_per_piece',
  'is_gluten_free',
  'is_lactose_free',
  'is_vegetarian',
  'is_vegan',
  'is_traditional',
  'sort_order',
]);

const CATERING_LIST_QUERY_KEYS = new Set(['limit', 'offset', 'q', 'is_visible']);

function validateCateringItem(rawItem, index) {
  const prefix = `items[${index}]`;
  const item = ensurePlainObject(rawItem, prefix);
  rejectUnknownKeys(item, CATERING_ITEM_ALLOWED_KEYS, prefix);

  const productId = parseFiniteNumber(item.product_id, `${prefix}.product_id`, {
    min: 1,
    max: 2_147_483_647,
    integer: true,
    allowNull: false,
  });
  if (productId === undefined) {
    throw new ValidationError(`Il campo '${prefix}.product_id' è obbligatorio.`, [
      { field: `${prefix}.product_id`, message: 'Campo obbligatorio (intero positivo)' },
    ]);
  }

  const quantity = parseFiniteNumber(item.quantity, `${prefix}.quantity`, {
    min: 0,
    max: 100_000,
    exclusiveMin: true,
    allowNull: false,
  });
  if (quantity === undefined) {
    throw new ValidationError(`Il campo '${prefix}.quantity' è obbligatorio.`, [
      { field: `${prefix}.quantity`, message: 'Campo obbligatorio (numero > 0)' },
    ]);
  }

  const validated = { product_id: productId, quantity };

  const assignIfDefined = (key, val) => {
    if (val !== undefined) validated[key] = val;
  };

  assignIfDefined('name', parseOptionalString(item.name, `${prefix}.name`, { maxLength: 200 }));
  assignIfDefined('description', parseOptionalString(item.description, `${prefix}.description`, { maxLength: 5000 }));
  assignIfDefined('image_url', parseOptionalString(item.image_url, `${prefix}.image_url`, { maxLength: 2048 }));
  assignIfDefined('is_sold_by_piece', parseBoolean(item.is_sold_by_piece, `${prefix}.is_sold_by_piece`, { allowNull: true }));
  assignIfDefined('price_per_kg', parseFiniteNumber(item.price_per_kg, `${prefix}.price_per_kg`, { min: 0, allowNull: true }));
  assignIfDefined('price_per_piece', parseFiniteNumber(item.price_per_piece, `${prefix}.price_per_piece`, { min: 0, allowNull: true }));
  assignIfDefined('is_gluten_free', parseBoolean(item.is_gluten_free, `${prefix}.is_gluten_free`, { allowNull: true }));
  assignIfDefined('is_lactose_free', parseBoolean(item.is_lactose_free, `${prefix}.is_lactose_free`, { allowNull: true }));
  assignIfDefined('is_vegetarian', parseBoolean(item.is_vegetarian, `${prefix}.is_vegetarian`, { allowNull: true }));
  assignIfDefined('is_vegan', parseBoolean(item.is_vegan, `${prefix}.is_vegan`, { allowNull: true }));
  assignIfDefined('is_traditional', parseBoolean(item.is_traditional, `${prefix}.is_traditional`, { allowNull: true }));
  assignIfDefined('sort_order', parseFiniteNumber(item.sort_order, `${prefix}.sort_order`, { min: -10000, max: 100000, integer: true, allowNull: true }));

  return validated;
}

export function validateCateringPayload(body, { partial = false } = {}) {
  const obj = ensurePlainObject(body, 'body');
  rejectUnknownKeys(obj, CATERING_ALLOWED_KEYS);

  if (partial && Object.keys(obj).length === 0) {
    throw new ValidationError('Almeno un campo da aggiornare è obbligatorio.', [
      { field: 'body', message: 'Oggetto vuoto non consentito' },
    ]);
  }

  const out = {};

  if (!partial || obj.name !== undefined) {
    const name = parseOptionalString(obj.name, 'name', {
      maxLength: 100,
      allowNull: false,
      nonEmpty: true,
    });
    if (name === undefined) {
      throw new ValidationError("Il campo 'name' è obbligatorio.", [
        { field: 'name', message: 'Campo obbligatorio' },
      ]);
    }
    out.name = name;
  }

  const assignIfDefined = (key, val) => {
    if (val !== undefined) out[key] = val;
  };

  assignIfDefined('description', parseOptionalString(obj.description, 'description', { maxLength: 5000 }));
  assignIfDefined('total_price', parseFiniteNumber(obj.total_price, 'total_price', { min: 0, allowNull: true }));
  assignIfDefined('discount_percentage', parseFiniteNumber(obj.discount_percentage, 'discount_percentage', { min: 0, max: 100, allowNull: true }));
  assignIfDefined('image_url', parseOptionalString(obj.image_url, 'image_url', { maxLength: 2048 }));
  assignIfDefined('images', parseImagesArray(obj.images, 'images'));
  assignIfDefined('is_gluten_free', parseBoolean(obj.is_gluten_free, 'is_gluten_free'));
  assignIfDefined('is_lactose_free', parseBoolean(obj.is_lactose_free, 'is_lactose_free'));
  assignIfDefined('is_vegetarian', parseBoolean(obj.is_vegetarian, 'is_vegetarian'));
  assignIfDefined('is_vegan', parseBoolean(obj.is_vegan, 'is_vegan'));
  assignIfDefined('is_traditional', parseBoolean(obj.is_traditional, 'is_traditional'));
  assignIfDefined('is_visible', parseBoolean(obj.is_visible, 'is_visible'));
  assignIfDefined('hide_at', parseTimestampIso(obj.hide_at, 'hide_at', { allowNull: true }));
  assignIfDefined('sort_order', parseFiniteNumber(obj.sort_order, 'sort_order', { min: -10000, max: 100000, integer: true, allowNull: true }));

  if (!partial || obj.items !== undefined) {
    if (obj.items === undefined) {
      out.items = [];
    } else {
      if (!Array.isArray(obj.items)) {
        throw new ValidationError("Il campo 'items' deve essere un array.", [
          { field: 'items', message: 'Deve essere un array' },
        ]);
      }
      if (obj.items.length > MAX_ARRAY_ITEMS) {
        throw new ValidationError(`Il campo 'items' può contenere al massimo ${MAX_ARRAY_ITEMS} elementi.`, [
          { field: 'items', message: `Massimo ${MAX_ARRAY_ITEMS} elementi` },
        ]);
      }
      out.items = obj.items.map((it, idx) => validateCateringItem(it, idx));
    }
  }

  return out;
}

export function validateCateringListQuery(query) {
  return parsePaginationAndBoolQuery(query, CATERING_LIST_QUERY_KEYS, { hasIsVisible: true });
}

// ============================================================================
// AGENT KEYS & MISC
// ============================================================================

const AGENT_KEY_CREATE_ALLOWED = new Set(['name', 'scopes', 'owner']);
const VALID_SCOPES_SET = new Set(VALID_SCOPES);

export function validateCreateAgentKeyPayload(body) {
  const obj = ensurePlainObject(body, 'body');
  rejectUnknownKeys(obj, AGENT_KEY_CREATE_ALLOWED);

  const name = parseOptionalString(obj.name, 'name', {
    maxLength: 100,
    allowNull: false,
    nonEmpty: true,
  });
  if (name === undefined) {
    throw new ValidationError("Il campo 'name' è obbligatorio.", [
      { field: 'name', message: 'Campo obbligatorio' },
    ]);
  }

  if (!Array.isArray(obj.scopes) || obj.scopes.length === 0) {
    throw new ValidationError("Il campo 'scopes' è obbligatorio e deve contenere almeno uno scope valido.", [
      { field: 'scopes', message: 'Deve essere un array non vuoto di scope validi' },
    ]);
  }

  const dedupedScopes = [];
  const seen = new Set();
  for (let i = 0; i < obj.scopes.length; i += 1) {
    const s = obj.scopes[i];
    if (typeof s !== 'string' || !VALID_SCOPES_SET.has(s)) {
      throw new ValidationError(`Scope non valido in 'scopes[${i}]': '${String(s)}'.`, [
        { field: `scopes[${i}]`, message: `Valori consentiti: ${VALID_SCOPES.join(', ')}` },
      ]);
    }
    if (!seen.has(s)) {
      seen.add(s);
      dedupedScopes.push(s);
    }
  }

  const owner = parseOptionalString(obj.owner, 'owner', { maxLength: 100, allowNull: true });

  return {
    name,
    scopes: dedupedScopes,
    ...(owner !== undefined ? { owner } : {}),
  };
}

export function validateEmptyObject(body) {
  if (body === undefined || body === null) return {};
  const obj = ensurePlainObject(body, 'body');
  rejectUnknownKeys(obj, new Set());
  return {};
}
