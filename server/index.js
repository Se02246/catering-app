import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from './db.js';

import authRoutes from './routes/auth.js';
import productRoutes from './routes/products.js';
import cateringRoutes from './routes/caterings.js';
import settingsRoutes from './routes/settings.js';
import quoteRoutes from './routes/quotes.js';
import reviewRoutes from './routes/reviews.js';
import eventRoutes from './routes/events.js';
import vehicleRoutes from './routes/vehicles.js';
import { museBotSyncMiddleware } from './utils/museBotSync.js';
import { createAgentStore } from './agent/store.js';
import { createAgentRouter } from './agent/routes.js';
import { createAgentKeysRouter } from './agent/keys-routes.js';
import { createBachecaStore } from './bacheca/store.js';
import { createBachecaRouter } from './bacheca/routes.js';
import { createBambuWatcher, resolveBambuConfig } from './bambu/watcher.js';
import { createBambuRouter } from './bambu/routes.js';
import { authenticateAdminSession, requireAdminSession } from './admin-auth/index.js';
import { isOriginAllowed, resolveAuthConfig } from './admin-auth/security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 3000;
const authCorsConfig = resolveAuthConfig();

// Necessario dietro reverse proxy (Coolify / Nginx / Vercel) per IP reale e cookie Secure
app.set('trust proxy', 1);

// CORS con allowlist coerente con WEBAUTHN_ORIGIN / CORS_ALLOWED_ORIGINS (+ localhost in dev)
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    if (isOriginAllowed(origin, authCorsConfig.allowedOrigins)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-CSRF-Token']
}));
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ limit: '25mb', extended: true }));

// Liveness: nessuna query al database. Se un health check (Coolify o
// monitoraggio esterno) chiama questa rotta ogni pochi minuti e la rotta
// interroga Neon, il compute non va mai in scale-to-zero (sospensione dopo
// 5 minuti senza query) e consuma CU-hours 24 ore su 24 anche senza utenti.
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Catering App Backend is running' });
});

// Verifica esplicita del database, da chiamare solo quando serve davvero
// (non da health check periodici frequenti: sveglia il compute Neon).
app.get('/api/health/db', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', message: 'Database connection is running' });
  } catch (error) {
    console.error('Database health check failed:', error);
    res.status(500).json({ status: 'error', message: 'Database connection failed' });
  }
});

app.get('/api/debug', requireAdminSession, (req, res) => {
  const safeHeaders = { ...req.headers };
  delete safeHeaders.cookie;
  delete safeHeaders.authorization;
  res.json({
    url: req.url,
    originalUrl: req.originalUrl,
    baseUrl: req.baseUrl,
    headers: safeHeaders
  });
});

app.use(museBotSyncMiddleware);

app.use(['/api/auth', '/auth'], authRoutes);
app.use(['/api/products', '/products'], productRoutes);
app.use(['/api/caterings', '/caterings'], cateringRoutes);
app.use(['/api/settings', '/settings'], settingsRoutes);
app.use(['/api/quotes', '/quotes'], quoteRoutes);
app.use(['/api/reviews', '/reviews'], reviewRoutes);
app.use(['/api/events', '/events'], eventRoutes);
app.use(['/api/vehicles', '/vehicles'], vehicleRoutes);

const agentStore = createAgentStore(pool);
app.use('/api/agent', createAgentRouter({ store: agentStore }));
app.use('/api/agent-keys', createAgentKeysRouter({ store: agentStore, authenticateAdminSession }));

const bachecaStore = createBachecaStore(pool);
app.use('/api/bacheca', createBachecaRouter({ store: bachecaStore, authenticateAdminSession }));

// Watcher Bambu (sola lettura): no-op se BAMBU_WATCHER_ENABLED non è true
// o mancano token/uid/seriale. Vedi docs/BAMBU_WATCHER.md.
const bambuWatcher = createBambuWatcher({
  config: resolveBambuConfig(process.env),
  bachecaStore,
});
app.use('/api/bambu', createBambuRouter({ watcher: bambuWatcher, bachecaStore }));
bambuWatcher.start();


// Serve static files from the React app
app.use(express.static(path.join(__dirname, '../dist')));

// The "catchall" handler: for any request that doesn't
// match one above, send back React's index.html file.
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../dist/index.html'));
});

// Always listen on PORT for non-serverless environments (like Coolify)
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

export default app;

