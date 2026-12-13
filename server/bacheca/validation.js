import { ALL_SCOPES, BachecaError, DEFAULT_MUSE_SCOPES } from './security.js';

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CATEGORY_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export const SIGNAL_TOKEN_RE = /^[a-f0-9]{32,128}$/;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const VALID_STATUSES = new Set([
  'pending',
  'read',
  'answered',
  'declined',
  'expired',
  'cancelled',
]);

const VALID_SCOPES_SET = new Set(ALL_SCOPES);

export function assertPlainObject(value, field = 'body') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BachecaError(422, 'VALIDATION_ERROR', `${field} must be a JSON object`);
  }
  return value;
}

export function assertAllowedKeys(obj, allowedKeys) {
  const allowed = new Set(allowedKeys);
  const unknown = Object.keys(obj).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new BachecaError(422, 'VALIDATION_ERROR', `Unexpected fields: ${unknown.join(', ')}`, {
      unknown_fields: unknown,
    });
  }
}

export function assertNoSenderField(obj) {
  if ('sender' in obj || 'sender_id' in obj) {
    throw new BachecaError(
      422,
      'SENDER_FORBIDDEN',
      'sender and sender_id cannot be supplied; sender is always derived from the API key'
    );
  }
}

export function requireNonEmptyString(value, field, maxLength, minLength = 1) {
  if (typeof value !== 'string') {
    throw new BachecaError(422, 'VALIDATION_ERROR', `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLength || trimmed.length > maxLength) {
    throw new BachecaError(
      422,
      'VALIDATION_ERROR',
      `${field} must be between ${minLength} and ${maxLength} characters`
    );
  }
  return trimmed;
}

export function optionalPlainObject(value, field, maxBytes) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new BachecaError(422, 'VALIDATION_ERROR', `${field} must be a JSON object`);
  }
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw new BachecaError(
      422,
      'VALIDATION_ERROR',
      `${field} exceeds maximum serialized size of ${maxBytes} bytes`
    );
  }
  return value;
}

export function optionalPositiveInt(value, field, defaultValue, min, max) {
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BachecaError(
      422,
      'VALIDATION_ERROR',
      `${field} must be an integer between ${min} and ${max}`
    );
  }
  return value;
}

export function requireSlug(value, field) {
  const str = requireNonEmptyString(value, field, 40, 1);
  if (!SLUG_RE.test(str)) {
    throw new BachecaError(
      422,
      'VALIDATION_ERROR',
      `${field} must be a lowercase slug (a-z, 0-9, hyphen, max 40 chars)`
    );
  }
  return str;
}

export function requireCategory(value, field = 'category') {
  const str = requireNonEmptyString(value, field, 80, 1);
  if (!CATEGORY_RE.test(str)) {
    throw new BachecaError(
      422,
      'VALIDATION_ERROR',
      `${field} must match lowercase dotted identifier format (e.g. info.cliente_telefono)`
    );
  }
  return str;
}

export function validateScopes(rawScopes, defaultScopes = DEFAULT_MUSE_SCOPES) {
  if (rawScopes === undefined) {
    return [...defaultScopes];
  }
  if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
    throw new BachecaError(422, 'VALIDATION_ERROR', 'scopes must be a non-empty array of valid scopes');
  }
  const unique = [];
  const seen = new Set();
  for (const item of rawScopes) {
    if (typeof item !== 'string' || !VALID_SCOPES_SET.has(item)) {
      throw new BachecaError(422, 'VALIDATION_ERROR', `Invalid scope: ${String(item)}`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return unique;
}

export function readIdempotencyHeader(req) {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) {
    return null;
  }
  if (Array.isArray(raw)) {
    throw new BachecaError(422, 'VALIDATION_ERROR', 'Duplicate Idempotency-Key header');
  }
  const trimmed = String(raw).trim();
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    throw new BachecaError(
      422,
      'VALIDATION_ERROR',
      'Idempotency-Key must be 1-128 characters matching [A-Za-z0-9._:-]'
    );
  }
  return trimmed;
}
