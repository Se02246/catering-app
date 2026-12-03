const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const RELEVANT_PREFIXES = [
  '/api/products',
  '/products',
  '/api/caterings',
  '/caterings',
  '/api/events',
  '/events',
  '/api/reviews',
  '/reviews',
  '/api/vehicles',
  '/vehicles',
  '/api/settings',
  '/settings',
];

function isRelevantCateringMutation(method, path) {
  if (!MUTATION_METHODS.has(method.toUpperCase())) return false;
  // Ignore quotes & auth explicitly, plus read-only AI vehicle analysis
  if (path.includes('/quotes') || path.includes('/auth') || path.endsWith('/ai-analyze')) {
    return false;
  }
  return RELEVANT_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Non-blocking webhook trigger to Muse-Bot after relevant catering-app DB writes.
 */
export function museBotSyncMiddleware(req, res, next) {
  const baseUrl = (process.env.MUSE_BOT_URL || '').trim().replace(/\/+$/, '');
  const syncToken = (process.env.MUSE_BOT_SYNC_TOKEN || '').trim();

  if (!baseUrl || !syncToken || !isRelevantCateringMutation(req.method, req.path)) {
    next();
    return;
  }

  res.on('finish', () => {
    if (res.statusCode < 200 || res.statusCode >= 400) return;

    fetch(`${baseUrl}/trigger-sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sync-token': syncToken,
      },
      body: JSON.stringify({
        source: 'catering',
        reason: `${req.method} ${req.path}`,
      }),
      signal: AbortSignal.timeout(4000),
    }).catch((err) => {
      console.warn(
        '[Muse-Bot sync trigger] Ignorato errore non bloccante:',
        err instanceof Error ? err.message : String(err)
      );
    });
  });

  next();
}
