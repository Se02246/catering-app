const PRODUCT_UPDATABLE_COLUMNS = Object.freeze([
  'name',
  'description',
  'menu_description',
  'price_per_kg',
  'image_url',
  'pieces_per_kg',
  'min_order_quantity',
  'order_increment',
  'show_servings',
  'servings_per_unit',
  'is_visible',
  'hide_at',
  'allow_multiple',
  'max_order_quantity',
  'images',
  'is_gluten_free',
  'is_lactose_free',
  'is_vegetarian',
  'is_vegan',
  'is_traditional',
  'is_savory',
  'is_sweet',
  'is_sold_by_piece',
  'price_per_piece',
  'hide_quantity',
  'hide_unit_price',
  'hide_in_menu',
  'hide_from_quotes',
]);

const CATERING_UPDATABLE_COLUMNS = Object.freeze([
  'name',
  'description',
  'total_price',
  'image_url',
  'discount_percentage',
  'images',
  'is_gluten_free',
  'is_lactose_free',
  'is_vegetarian',
  'is_vegan',
  'is_traditional',
  'is_visible',
  'hide_at',
  'sort_order',
]);

const CATERING_SELECT_QUERY = `
  SELECT
    c.*,
    COALESCE(
      json_agg(
        json_build_object(
          'product_id', ci.product_id,
          'quantity', ci.quantity,
          'name', COALESCE(ci.name, p.name),
          'description', COALESCE(ci.description, p.description),
          'price_per_kg', COALESCE(ci.price_per_kg, p.price_per_kg),
          'image_url', COALESCE(ci.image_url, p.image_url),
          'images', p.images,
          'pieces_per_kg', p.pieces_per_kg,
          'min_order_quantity', p.min_order_quantity,
          'order_increment', p.order_increment,
          'show_servings', p.show_servings,
          'servings_per_unit', p.servings_per_unit,
          'allow_multiple', p.allow_multiple,
          'max_order_quantity', p.max_order_quantity,
          'is_gluten_free', COALESCE(ci.is_gluten_free, p.is_gluten_free),
          'is_lactose_free', COALESCE(ci.is_lactose_free, p.is_lactose_free),
          'is_vegetarian', COALESCE(ci.is_vegetarian, p.is_vegetarian),
          'is_vegan', COALESCE(ci.is_vegan, p.is_vegan),
          'is_traditional', COALESCE(ci.is_traditional, p.is_traditional),
          'is_sold_by_piece', COALESCE(ci.is_sold_by_piece, p.is_sold_by_piece),
          'price_per_piece', COALESCE(ci.price_per_piece, p.price_per_piece),
          'hide_quantity', p.hide_quantity,
          'hide_unit_price', p.hide_unit_price,
          'sort_order', ci.sort_order
        ) ORDER BY ci.sort_order ASC, ci.id ASC
      ) FILTER (WHERE ci.id IS NOT NULL),
      '[]'::json
    ) AS items
  FROM caterings c
  LEFT JOIN catering_items ci ON c.id = ci.catering_id
  LEFT JOIN products p ON ci.product_id = p.id
`;

function resolveImagesFields(data) {
  const imagesArray =
    data.images !== undefined
      ? data.images || []
      : data.image_url
        ? [data.image_url]
        : [];
  const mainImage = imagesArray.length > 0 ? imagesArray[0] : data.image_url ?? null;
  return { imagesArray, mainImage };
}

async function insertCateringItems(client, cateringId, items) {
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    await client.query(
      `INSERT INTO catering_items (
        catering_id, product_id, quantity, name, description, image_url,
        is_sold_by_piece, price_per_kg, price_per_piece,
        is_gluten_free, is_lactose_free, is_vegetarian, is_vegan, is_traditional, sort_order
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        cateringId,
        item.product_id,
        item.quantity,
        item.name ?? null,
        item.description ?? null,
        item.image_url ?? null,
        item.is_sold_by_piece !== undefined ? item.is_sold_by_piece : null,
        item.price_per_kg ?? null,
        item.price_per_piece ?? null,
        item.is_gluten_free !== undefined ? item.is_gluten_free : null,
        item.is_lactose_free !== undefined ? item.is_lactose_free : null,
        item.is_vegetarian !== undefined ? item.is_vegetarian : null,
        item.is_vegan !== undefined ? item.is_vegan : null,
        item.is_traditional !== undefined ? item.is_traditional : null,
        item.sort_order !== undefined && item.sort_order !== null ? item.sort_order : idx,
      ]
    );
  }
}

/**
 * Store parametrizzato per PostgreSQL (iniettabile con pool finto per i test).
 */
export function createAgentStore(pool) {
  return {
    // ------------------------------------------------------------------------
    // AGENT API KEYS
    // ------------------------------------------------------------------------
    async findApiKeyByHash(keyHash) {
      const result = await pool.query(
        `SELECT id, name, key_prefix, key_hash, scopes, owner, created_at, last_used_at, revoked_at
         FROM agent_api_keys
         WHERE key_hash = $1
         LIMIT 1`,
        [keyHash]
      );
      return result.rows[0] || null;
    },

    async touchApiKeyLastUsed(keyId) {
      await pool.query(
        'UPDATE agent_api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = $1',
        [keyId]
      );
    },

    async listApiKeys() {
      const result = await pool.query(
        `SELECT id, name, key_prefix, scopes, owner, created_at, last_used_at, revoked_at
         FROM agent_api_keys
         ORDER BY created_at DESC, id DESC`
      );
      return result.rows;
    },

    async countActiveApiKeys() {
      const result = await pool.query(
        'SELECT COUNT(*)::int AS count FROM agent_api_keys WHERE revoked_at IS NULL'
      );
      return Number(result.rows[0]?.count || 0);
    },

    async createApiKey({ name, key_prefix, key_hash, scopes, owner = null }) {
      const result = await pool.query(
        `INSERT INTO agent_api_keys (name, key_prefix, key_hash, scopes, owner)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, key_prefix, scopes, owner, created_at, last_used_at, revoked_at`,
        [name, key_prefix, key_hash, scopes, owner]
      );
      return result.rows[0];
    },

    async revokeApiKey(id) {
      const result = await pool.query(
        `UPDATE agent_api_keys
         SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP)
         WHERE id = $1
         RETURNING id, name, key_prefix, scopes, owner, created_at, last_used_at, revoked_at`,
        [id]
      );
      return result.rows[0] || null;
    },

    // ------------------------------------------------------------------------
    // AUDIT LOG & IDEMPOTENCY
    // ------------------------------------------------------------------------
    async writeAuditLog({ key_id = null, action, resource, resource_id = null, details = null }) {
      await pool.query(
        `INSERT INTO agent_audit_log (key_id, action, resource, resource_id, details)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          key_id,
          action,
          resource,
          resource_id !== null && resource_id !== undefined ? String(resource_id) : null,
          details ? JSON.stringify(details) : null,
        ]
      );
    },

    async findIdempotencyKey(keyId, idempotencyKey) {
      const result = await pool.query(
        `SELECT id, key_id, idempotency_key, method, path, request_hash, response_status, response_body, created_at
         FROM agent_idempotency_keys
         WHERE key_id = $1 AND idempotency_key = $2
         LIMIT 1`,
        [keyId, idempotencyKey]
      );
      return result.rows[0] || null;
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
      await pool.query(
        `INSERT INTO agent_idempotency_keys (
           key_id, idempotency_key, method, path, request_hash, response_status, response_body
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (key_id, idempotency_key) DO UPDATE SET
           method = EXCLUDED.method,
           path = EXCLUDED.path,
           request_hash = EXCLUDED.request_hash,
           response_status = EXCLUDED.response_status,
           response_body = EXCLUDED.response_body,
           created_at = CURRENT_TIMESTAMP`,
        [
          key_id,
          idempotency_key,
          method,
          path,
          request_hash,
          response_status,
          JSON.stringify(response_body),
        ]
      );
    },

    // ------------------------------------------------------------------------
    // QUOTES
    // ------------------------------------------------------------------------
    async listQuotes({ limit = 50, offset = 0, needs_sync, q, event_date_from, event_date_to } = {}) {
      const conditions = [];
      const params = [];

      if (needs_sync !== undefined) {
        params.push(needs_sync);
        conditions.push(`needs_sync = $${params.length}`);
      }
      if (q) {
        params.push(`%${q}%`);
        conditions.push(`client_name ILIKE $${params.length}`);
      }
      if (event_date_from) {
        params.push(event_date_from);
        conditions.push(`event_date >= $${params.length}`);
      }
      if (event_date_to) {
        params.push(event_date_to);
        conditions.push(`event_date <= $${params.length}`);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const countRes = await pool.query(
        `SELECT COUNT(*)::int AS total FROM quotes ${whereClause}`,
        params
      );
      const total = Number(countRes.rows[0]?.total || 0);

      const listParams = [...params, limit, offset];
      const rowsRes = await pool.query(
        `SELECT * FROM quotes
         ${whereClause}
         ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        listParams
      );

      return { rows: rowsRes.rows, total };
    },

    async getQuoteById(id) {
      const result = await pool.query('SELECT * FROM quotes WHERE id = $1 LIMIT 1', [id]);
      return result.rows[0] || null;
    },

    async createQuote(data) {
      const result = await pool.query(
        `INSERT INTO quotes (
           items, total_price, is_gluten_free, is_lactose_free, is_vegetarian,
           is_vegan, is_traditional, notes, menu_notes, event_date, client_name,
           needs_sync, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         RETURNING *`,
        [
          JSON.stringify(data.items),
          data.total_price,
          data.is_gluten_free || false,
          data.is_lactose_free || false,
          data.is_vegetarian || false,
          data.is_vegan || false,
          data.is_traditional || false,
          data.notes ?? null,
          data.menu_notes ?? null,
          data.event_date ?? null,
          data.client_name ?? null,
        ]
      );
      return result.rows[0];
    },

    async updateQuote(id, data) {
      const result = await pool.query(
        `UPDATE quotes
         SET items = $1,
             total_price = $2,
             is_gluten_free = $3,
             is_lactose_free = $4,
             is_vegetarian = $5,
             is_vegan = $6,
             is_traditional = $7,
             notes = $8,
             menu_notes = $9,
             event_date = $10,
             client_name = $11,
             needs_sync = true,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $12
         RETURNING *`,
        [
          JSON.stringify(data.items),
          data.total_price,
          data.is_gluten_free || false,
          data.is_lactose_free || false,
          data.is_vegetarian || false,
          data.is_vegan || false,
          data.is_traditional || false,
          data.notes ?? null,
          data.menu_notes ?? null,
          data.event_date ?? null,
          data.client_name ?? null,
          id,
        ]
      );
      return result.rows[0] || null;
    },

    async deleteQuote(id) {
      const result = await pool.query('DELETE FROM quotes WHERE id = $1 RETURNING id', [id]);
      return result.rows[0] || null;
    },

    async markQuoteSynced(id) {
      const result = await pool.query(
        'UPDATE quotes SET needs_sync = false WHERE id = $1 RETURNING *',
        [id]
      );
      return result.rows[0] || null;
    },

    // ------------------------------------------------------------------------
    // PRODUCTS
    // ------------------------------------------------------------------------
    async listProducts({ limit = 50, offset = 0, q, is_visible } = {}) {
      const conditions = [];
      const params = [];

      if (q) {
        params.push(`%${q}%`);
        conditions.push(`name ILIKE $${params.length}`);
      }
      if (is_visible !== undefined) {
        params.push(is_visible);
        conditions.push(`is_visible = $${params.length}`);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const countRes = await pool.query(
        `SELECT COUNT(*)::int AS total FROM products ${whereClause}`,
        params
      );
      const total = Number(countRes.rows[0]?.total || 0);

      const listParams = [...params, limit, offset];
      const rowsRes = await pool.query(
        `SELECT * FROM products
         ${whereClause}
         ORDER BY name ASC, id ASC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        listParams
      );

      return { rows: rowsRes.rows, total };
    },

    async getProductById(id) {
      const result = await pool.query('SELECT * FROM products WHERE id = $1 LIMIT 1', [id]);
      return result.rows[0] || null;
    },

    async createProduct(data) {
      const { imagesArray, mainImage } = resolveImagesFields(data);
      const result = await pool.query(
        `INSERT INTO products (
           name, description, menu_description, price_per_kg, image_url, pieces_per_kg,
           min_order_quantity, order_increment, show_servings, servings_per_unit,
           is_visible, hide_at, allow_multiple, max_order_quantity, images,
           is_gluten_free, is_lactose_free, is_vegetarian, is_vegan, is_traditional,
           is_savory, is_sweet, is_sold_by_piece, price_per_piece,
           hide_quantity, hide_unit_price, hide_in_menu, hide_from_quotes
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12, $13, $14, $15,
           $16, $17, $18, $19, $20,
           $21, $22, $23, $24,
           $25, $26, $27, $28
         ) RETURNING *`,
        [
          data.name,
          data.description ?? null,
          data.menu_description ?? null,
          data.price_per_kg,
          mainImage,
          data.pieces_per_kg ?? null,
          data.min_order_quantity ?? 1,
          data.order_increment !== undefined && data.order_increment !== null ? data.order_increment : 1,
          data.show_servings || false,
          data.servings_per_unit ?? null,
          data.is_visible !== undefined ? data.is_visible : true,
          data.hide_at ?? null,
          data.allow_multiple || false,
          data.max_order_quantity ?? null,
          imagesArray,
          data.is_gluten_free || false,
          data.is_lactose_free || false,
          data.is_vegetarian || false,
          data.is_vegan || false,
          data.is_traditional || false,
          data.is_savory || false,
          data.is_sweet || false,
          data.is_sold_by_piece || false,
          data.price_per_piece ?? null,
          data.hide_quantity || false,
          data.hide_unit_price || false,
          data.hide_in_menu || false,
          data.hide_from_quotes || false,
        ]
      );
      return result.rows[0];
    },

    async updateProduct(id, patch) {
      const normalized = { ...patch };
      if (normalized.images !== undefined || normalized.image_url !== undefined) {
        const { imagesArray, mainImage } = resolveImagesFields(normalized);
        if (normalized.images !== undefined) {
          normalized.images = imagesArray;
          if (normalized.image_url === undefined) {
            normalized.image_url = mainImage;
          }
        } else if (normalized.image_url !== undefined && normalized.image_url !== null) {
          normalized.images = [normalized.image_url];
        }
      }

      const assignments = [];
      const values = [];
      for (const col of PRODUCT_UPDATABLE_COLUMNS) {
        if (Object.prototype.hasOwnProperty.call(normalized, col)) {
          values.push(normalized[col]);
          assignments.push(`${col} = $${values.length}`);
        }
      }

      if (assignments.length === 0) {
        return this.getProductById(id);
      }

      values.push(id);
      const result = await pool.query(
        `UPDATE products SET ${assignments.join(', ')} WHERE id = $${values.length} RETURNING *`,
        values
      );
      return result.rows[0] || null;
    },

    async deleteProduct(id) {
      const result = await pool.query('DELETE FROM products WHERE id = $1 RETURNING id', [id]);
      return result.rows[0] || null;
    },

    // ------------------------------------------------------------------------
    // CATERINGS (PACKAGES)
    // ------------------------------------------------------------------------
    async listCaterings({ limit = 50, offset = 0, q, is_visible } = {}) {
      const conditions = [];
      const params = [];

      if (q) {
        params.push(`%${q}%`);
        conditions.push(`c.name ILIKE $${params.length}`);
      }
      if (is_visible !== undefined) {
        params.push(is_visible);
        conditions.push(`c.is_visible = $${params.length}`);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const countRes = await pool.query(
        `SELECT COUNT(*)::int AS total FROM caterings c ${whereClause}`,
        params
      );
      const total = Number(countRes.rows[0]?.total || 0);

      const listParams = [...params, limit, offset];
      const rowsRes = await pool.query(
        `${CATERING_SELECT_QUERY}
         ${whereClause}
         GROUP BY c.id
         ORDER BY c.sort_order ASC, c.created_at DESC, c.id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        listParams
      );

      return { rows: rowsRes.rows, total };
    },

    async getCateringById(id) {
      const result = await pool.query(
        `${CATERING_SELECT_QUERY}
         WHERE c.id = $1
         GROUP BY c.id
         LIMIT 1`,
        [id]
      );
      return result.rows[0] || null;
    },

    async createCatering(data) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { imagesArray, mainImage } = resolveImagesFields(data);
        const cateringRes = await client.query(
          `INSERT INTO caterings (
             name, description, total_price, image_url, discount_percentage, images,
             is_gluten_free, is_lactose_free, is_vegetarian, is_vegan, is_traditional,
             is_visible, hide_at, sort_order
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           RETURNING id`,
          [
            data.name,
            data.description ?? null,
            data.total_price ?? null,
            mainImage,
            data.discount_percentage ?? 0,
            imagesArray,
            data.is_gluten_free || false,
            data.is_lactose_free || false,
            data.is_vegetarian || false,
            data.is_vegan || false,
            data.is_traditional || false,
            data.is_visible !== undefined ? data.is_visible : true,
            data.hide_at ?? null,
            data.sort_order ?? 0,
          ]
        );
        const cateringId = cateringRes.rows[0].id;
        await insertCateringItems(client, cateringId, data.items || []);

        const fullRes = await client.query(
          `${CATERING_SELECT_QUERY} WHERE c.id = $1 GROUP BY c.id LIMIT 1`,
          [cateringId]
        );
        await client.query('COMMIT');
        return fullRes.rows[0];
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    async updateCatering(id, patch) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const normalized = { ...patch };
        delete normalized.items;

        if (normalized.images !== undefined || normalized.image_url !== undefined) {
          const { imagesArray, mainImage } = resolveImagesFields(normalized);
          if (normalized.images !== undefined) {
            normalized.images = imagesArray;
            if (normalized.image_url === undefined) {
              normalized.image_url = mainImage;
            }
          } else if (normalized.image_url !== undefined && normalized.image_url !== null) {
            normalized.images = [normalized.image_url];
          }
        }

        const assignments = [];
        const values = [];
        for (const col of CATERING_UPDATABLE_COLUMNS) {
          if (Object.prototype.hasOwnProperty.call(normalized, col)) {
            values.push(normalized[col]);
            assignments.push(`${col} = $${values.length}`);
          }
        }

        if (assignments.length > 0) {
          values.push(id);
          const updateRes = await client.query(
            `UPDATE caterings SET ${assignments.join(', ')} WHERE id = $${values.length} RETURNING id`,
            values
          );
          if (updateRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return null;
          }
        } else {
          const existsRes = await client.query('SELECT id FROM caterings WHERE id = $1 LIMIT 1', [id]);
          if (existsRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return null;
          }
        }

        if (patch.items !== undefined) {
          await client.query('DELETE FROM catering_items WHERE catering_id = $1', [id]);
          await insertCateringItems(client, id, patch.items);
        }

        const fullRes = await client.query(
          `${CATERING_SELECT_QUERY} WHERE c.id = $1 GROUP BY c.id LIMIT 1`,
          [id]
        );
        await client.query('COMMIT');
        return fullRes.rows[0] || null;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    async deleteCatering(id) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM catering_items WHERE catering_id = $1', [id]);
        const result = await client.query('DELETE FROM caterings WHERE id = $1 RETURNING id', [id]);
        if (result.rows.length === 0) {
          await client.query('ROLLBACK');
          return null;
        }
        await client.query('COMMIT');
        return result.rows[0];
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
