import express from 'express';
import { pool } from '../db.js';
import { requireAdminSession } from '../admin-auth/index.js';

const router = express.Router();

// Get all caterings (with items)
router.get('/', async (req, res) => {
    try {
        // Enable Vercel CDN caching
        res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=3600');
        const query = `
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
                ) as items
            FROM caterings c
            LEFT JOIN catering_items ci ON c.id = ci.catering_id
            LEFT JOIN products p ON ci.product_id = p.id
            GROUP BY c.id
            ORDER BY c.sort_order ASC, c.created_at DESC
        `;

        const result = await pool.query(query);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Server error' });
    }
});

// Reorder packages (Admin)
router.put('/reorder', requireAdminSession, async (req, res) => {
    const { packages } = req.body; // Array of { id, sort_order }

    if (!packages || !Array.isArray(packages)) {
        return res.status(400).json({ error: 'Invalid input' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        for (const pkg of packages) {
            await client.query(
                'UPDATE caterings SET sort_order = $1 WHERE id = $2',
                [pkg.sort_order, pkg.id]
            );
        }

        await client.query('COMMIT');
        res.json({ message: 'Packages reordered successfully' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ error: 'Server error' });
    } finally {
        client.release();
    }
});

// Create a new catering package (Admin)
router.post('/', requireAdminSession, async (req, res) => {
    const { name, description, total_price, image_url, items, discount_percentage, images, is_gluten_free, is_lactose_free, is_vegetarian, is_vegan, is_traditional, is_visible, hide_at } = req.body;
    // items is an array of { product_id, quantity }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Ensure images array is populated, fallback to image_url if needed
        const imagesArray = images || (image_url ? [image_url] : []);
        const mainImage = imagesArray.length > 0 ? imagesArray[0] : image_url;

        const cateringResult = await client.query(
            'INSERT INTO caterings (name, description, total_price, image_url, discount_percentage, images, is_gluten_free, is_lactose_free, is_vegetarian, is_vegan, is_traditional, is_visible, hide_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *',
            [name, description, total_price, mainImage, discount_percentage || 0, imagesArray, is_gluten_free || false, is_lactose_free || false, is_vegetarian || false, is_vegan || false, is_traditional || false, is_visible !== undefined ? is_visible : true, hide_at || null]
        );
        const cateringId = cateringResult.rows[0].id;

        for (let [idx, item] of items.entries()) {
            await client.query(
                `INSERT INTO catering_items (
                    catering_id, product_id, quantity, name, description, image_url, 
                    is_sold_by_piece, price_per_kg, price_per_piece, 
                    is_gluten_free, is_lactose_free, is_vegetarian, is_vegan, is_traditional, sort_order
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
                [
                    cateringId, item.product_id, item.quantity, item.name || null, item.description || null, item.image_url || null,
                    item.is_sold_by_piece !== undefined ? item.is_sold_by_piece : null,
                    item.price_per_kg || null, item.price_per_piece || null,
                    item.is_gluten_free !== undefined ? item.is_gluten_free : null,
                    item.is_lactose_free !== undefined ? item.is_lactose_free : null,
                    item.is_vegetarian !== undefined ? item.is_vegetarian : null,
                    item.is_vegan !== undefined ? item.is_vegan : null,
                    item.is_traditional !== undefined ? item.is_traditional : null,
                    idx
                ]
            );
        }

        await client.query('COMMIT');
        res.json({ ...cateringResult.rows[0], items });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ error: 'Server error' });
    } finally {
        client.release();
    }
});

// Update a catering package (Admin)
router.put('/:id', requireAdminSession, async (req, res) => {
    const { id } = req.params;
    const { name, description, total_price, image_url, items, discount_percentage, images, is_gluten_free, is_lactose_free, is_vegetarian, is_vegan, is_traditional, is_visible, hide_at } = req.body;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const imagesArray = images || (image_url ? [image_url] : []);
        const mainImage = imagesArray.length > 0 ? imagesArray[0] : image_url;

        // Update catering details
        const cateringResult = await client.query(
            'UPDATE caterings SET name = $1, description = $2, total_price = $3, image_url = $4, discount_percentage = $5, images = $6, is_gluten_free = $7, is_lactose_free = $8, is_vegetarian = $9, is_vegan = $10, is_traditional = $11, is_visible = $12, hide_at = $13 WHERE id = $14 RETURNING *',
            [name, description, total_price, mainImage, discount_percentage || 0, imagesArray, is_gluten_free || false, is_lactose_free || false, is_vegetarian || false, is_vegan || false, is_traditional || false, is_visible !== undefined ? is_visible : true, hide_at || null, id]
        );

        if (cateringResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Catering package not found' });
        }

        // Delete existing items
        await client.query('DELETE FROM catering_items WHERE catering_id = $1', [id]);

        // Insert new items
        for (let [idx, item] of items.entries()) {
            await client.query(
                `INSERT INTO catering_items (
                    catering_id, product_id, quantity, name, description, image_url, 
                    is_sold_by_piece, price_per_kg, price_per_piece, 
                    is_gluten_free, is_lactose_free, is_vegetarian, is_vegan, is_traditional, sort_order
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
                [
                    id, item.product_id, item.quantity, item.name || null, item.description || null, item.image_url || null,
                    item.is_sold_by_piece !== undefined ? item.is_sold_by_piece : null,
                    item.price_per_kg || null, item.price_per_piece || null,
                    item.is_gluten_free !== undefined ? item.is_gluten_free : null,
                    item.is_lactose_free !== undefined ? item.is_lactose_free : null,
                    item.is_vegetarian !== undefined ? item.is_vegetarian : null,
                    item.is_vegan !== undefined ? item.is_vegan : null,
                    item.is_traditional !== undefined ? item.is_traditional : null,
                    idx
                ]
            );
        }

        await client.query('COMMIT');
        res.json({ ...cateringResult.rows[0], items });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ error: 'Server error' });
    } finally {
        client.release();
    }
});

// Delete a catering package (Admin)
router.delete('/:id', requireAdminSession, async (req, res) => {
    const { id } = req.params;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Items are deleted automatically via CASCADE if configured, but let's be safe/explicit or rely on FK
        // Assuming ON DELETE CASCADE is NOT set for safety in this snippet, we delete items first.
        // If your schema has ON DELETE CASCADE, this is redundant but harmless.
        await client.query('DELETE FROM catering_items WHERE catering_id = $1', [id]);

        const result = await client.query('DELETE FROM caterings WHERE id = $1 RETURNING *', [id]);

        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Catering package not found' });
        }

        await client.query('COMMIT');
        res.json({ message: 'Catering package deleted successfully' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ error: 'Server error' });
    } finally {
        client.release();
    }
});

// Recalculate all catering package prices by a percentage (Admin)
router.post('/recalculate', requireAdminSession, async (req, res) => {
    const { percentage } = req.body;
    if (percentage === undefined || isNaN(percentage)) {
        return res.status(400).json({ error: 'Invalid percentage value' });
    }

    const factor = 1 + (parseFloat(percentage) / 100);

    try {
        await pool.query(
            'UPDATE caterings SET total_price = total_price * $1',
            [factor]
        );
        res.json({ success: true, message: `Package prices updated by ${percentage}%` });
    } catch (err) {
        console.error('Error recalculating catering prices:', err);
        res.status(500).json({ error: 'Server error recalculating prices' });
    }
});

// Batch update catering package prices (Admin)
router.post('/batch-update', requireAdminSession, async (req, res) => {
    const { updates } = req.body; // Array of { id, total_price }
    if (!Array.isArray(updates)) {
        return res.status(400).json({ error: 'Invalid updates format' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const update of updates) {
            await client.query(
                'UPDATE caterings SET total_price = $1 WHERE id = $2',
                [update.total_price, update.id]
            );
        }
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error in batch update caterings:', err);
        res.status(500).json({ error: 'Server error during batch update' });
    } finally {
        client.release();
    }
});

export default router;
