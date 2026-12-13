import { BachecaError } from './security.js';
import { CATEGORY_RE, SLUG_RE } from './validation.js';

export const MANDATORY_YELLOW_CATEGORIES = Object.freeze([
  'ordini.cancella',
  'preventivi.cancella',
  'clienti.cancella',
]);

export const DEFAULT_PERMISSION_RULES = Object.freeze({
  // Verde consigliato — fai subito (inclusi elenco clienti e posizione realtime)
  'info.cliente_telefono': { default: 'green' },
  'info.cliente_posizione': { default: 'green' },
  'info.ordine': { default: 'green' },
  'info.agenda': { default: 'green' },
  'info.prezzo': { default: 'green' },
  'info.consegna': { default: 'green' },
  'info.clienti_elenco': { default: 'green' },
  'info.posizione_proprietario': { default: 'green' },
  'promemoria.crea': { default: 'green' },
  'promemoria.sposta': { default: 'green' },
  'coordinamento.avviso': { default: 'green' },
  'coordinamento.consegna': { default: 'green' },
  'coordinamento.riepilogo': { default: 'green' },
  'ordini.segna_consegnato': { default: 'green' },
  'ordini.segna_pagato': { default: 'green' },
  'ordini.crea': { default: 'green' },
  'clienti.aggiorna_contatto': { default: 'green' },
  'ordini.nota': { default: 'green' },
  'messaggio.passa': { default: 'green' },
  'info.pubblica': { default: 'green' },

  // Giallo consigliato — chiedi al proprietario
  'ordini.cancella': { default: 'yellow' },
  'preventivi.cancella': { default: 'yellow' },
  'clienti.cancella': { default: 'yellow' },
  'ordini.modifica_confermato': { default: 'yellow' },
  'info.guadagni': { default: 'yellow' },
  'messaggi.scrivi_cliente': { default: 'yellow' },
  pubblicazione: { default: 'yellow' },
  acquisti: { default: 'yellow' },
  'info.messaggi_privati': { default: 'yellow' },
  'info.dati_sensibili': { default: 'yellow' },
  'casa.dispositivi': { default: 'yellow' },
  'impegni.economici': { default: 'yellow' },

  // Rosso: vuoto all'inizio (solo se il proprietario decide in seguito)
});

const VALID_LEVELS = new Set(['green', 'yellow', 'red']);

export function cloneDefaultPermissionRules() {
  return structuredClone(DEFAULT_PERMISSION_RULES);
}

export function isCancellationCategory(category) {
  if (MANDATORY_YELLOW_CATEGORIES.includes(category)) {
    return true;
  }
  return /(^|\.)(cancella|elimina|delete)(\.|$)/i.test(category);
}

export function addMonthsIso(isoDate, months) {
  const date = new Date(isoDate);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();

  const targetMonthIndex = month + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;

  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);

  const result = new Date(
    Date.UTC(
      targetYear,
      normalizedMonth,
      clampedDay,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds()
    )
  );
  return result.toISOString();
}

export function validatePermissionRules(rawRules) {
  if (rawRules === null || typeof rawRules !== 'object' || Array.isArray(rawRules)) {
    throw new BachecaError(422, 'VALIDATION_ERROR', 'rules must be a JSON object mapping categories');
  }

  const entries = Object.entries(rawRules);
  if (entries.length > 200) {
    throw new BachecaError(422, 'VALIDATION_ERROR', 'rules cannot contain more than 200 categories');
  }

  const normalized = {};

  for (const [category, rawRule] of entries) {
    if (!CATEGORY_RE.test(category)) {
      throw new BachecaError(422, 'VALIDATION_ERROR', `Invalid category name in rules: ${category}`);
    }
    if (rawRule === null || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
      throw new BachecaError(
        422,
        'VALIDATION_ERROR',
        `Rule for category "${category}" must be an object`
      );
    }

    if (typeof rawRule.default !== 'string' || !VALID_LEVELS.has(rawRule.default)) {
      throw new BachecaError(
        422,
        'VALIDATION_ERROR',
        `Rule for category "${category}" must include valid "default" level (green|yellow|red)`
      );
    }

    const cleanRule = { default: rawRule.default };

    for (const [key, val] of Object.entries(rawRule)) {
      if (key === 'default') continue;
      if (!SLUG_RE.test(key)) {
        throw new BachecaError(
          422,
          'VALIDATION_ERROR',
          `Invalid sender slug "${key}" in rule for "${category}"`
        );
      }
      if (typeof val !== 'string' || !VALID_LEVELS.has(val)) {
        throw new BachecaError(
          422,
          'VALIDATION_ERROR',
          `Invalid level for "${category}.${key}" (expected green|yellow|red)`
        );
      }
      cleanRule[key] = val;
    }

    normalized[category] = cleanRule;
  }

  return normalized;
}

export function evaluateEffectivePermission(form, category, senderId = null, now = new Date()) {
  const rule = form.rules?.[category];
  let configuredLevel = null;
  let senderOverrideUsed = false;

  if (rule) {
    if (senderId && rule[senderId]) {
      configuredLevel = rule[senderId] ?? rule.default;
      senderOverrideUsed = true;
    } else {
      configuredLevel = rule.default;
    }
  }

  const reconfirmExpired = Boolean(
    form.reconfirm_due_at && now.getTime() > Date.parse(form.reconfirm_due_at)
  );

  if (isCancellationCategory(category)) {
    return {
      category,
      sender_id: senderId ?? null,
      configured_level: configuredLevel,
      effective_level: 'yellow',
      reason: 'cancellation_always_yellow',
      requires_double_confirm: 'CANCELLA',
      form_version: form.version,
      accepted_by_owner: form.accepted_by_owner,
      reconfirm_due_at: form.reconfirm_due_at,
      reconfirm_expired: reconfirmExpired,
    };
  }

  if (!form.accepted_by_owner) {
    return {
      category,
      sender_id: senderId ?? null,
      configured_level: configuredLevel,
      effective_level: 'yellow',
      reason: 'not_accepted',
      requires_double_confirm: null,
      form_version: form.version,
      accepted_by_owner: form.accepted_by_owner,
      reconfirm_due_at: form.reconfirm_due_at,
      reconfirm_expired: reconfirmExpired,
    };
  }

  if (reconfirmExpired) {
    return {
      category,
      sender_id: senderId ?? null,
      configured_level: configuredLevel,
      effective_level: 'yellow',
      reason: 'reconfirm_expired',
      requires_double_confirm: null,
      form_version: form.version,
      accepted_by_owner: form.accepted_by_owner,
      reconfirm_due_at: form.reconfirm_due_at,
      reconfirm_expired: true,
    };
  }

  if (configuredLevel === null) {
    return {
      category,
      sender_id: senderId ?? null,
      configured_level: null,
      effective_level: 'yellow',
      reason: 'out_of_form',
      requires_double_confirm: null,
      form_version: form.version,
      accepted_by_owner: form.accepted_by_owner,
      reconfirm_due_at: form.reconfirm_due_at,
      reconfirm_expired: false,
    };
  }

  return {
    category,
    sender_id: senderId ?? null,
    configured_level: configuredLevel,
    effective_level: configuredLevel,
    reason: senderOverrideUsed ? 'sender_exception' : 'form_rule',
    requires_double_confirm: null,
    form_version: form.version,
    accepted_by_owner: form.accepted_by_owner,
    reconfirm_due_at: form.reconfirm_due_at,
    reconfirm_expired: false,
  };
}

export function buildEffectivePermissionSummary(form, now = new Date()) {
  const out = {};
  for (const category of Object.keys(form.rules || {})) {
    out[category] = evaluateEffectivePermission(form, category, null, now).effective_level;
  }
  return out;
}
