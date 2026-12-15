import { pool } from '../db.js';
import { createAdminAuthStore } from './store.js';
import { createAdminAuthMiddleware } from './middleware.js';
import { createAdminAuthRouter } from './routes.js';

export const adminAuthStore = createAdminAuthStore(pool);
export const adminAuthMiddleware = createAdminAuthMiddleware({ store: adminAuthStore });
export const requireAdminSession = adminAuthMiddleware.requireAdmin({
  allowedScopes: ['full'],
  checkCsrf: true,
});
export const attachAdminSession = adminAuthMiddleware.attachAdminSession;
export const authenticateAdminSession = adminAuthMiddleware.authenticateAdminSession;

export const adminAuthRouter = createAdminAuthRouter({
  store: adminAuthStore,
  middleware: adminAuthMiddleware,
});

export { createAdminAuthStore, createAdminAuthMiddleware, createAdminAuthRouter };
