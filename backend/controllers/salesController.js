const db = require('../config/db');
const jwt = require('jsonwebtoken');
const { applyMovement } = require('../services/inventoryService');
const { logCashMovement, closePastDayActiveFloats } = require('../services/cashMovementService');
const { AppValidationError } = require('../utils/errors');
const auditService = require('../services/auditService');

const normalizeBoolean = (value) => value === true || value === 1 || value === '1' || value === 'true';

const normalizeSerialIds = (serialIds) => {
    if (!Array.isArray(serialIds)) return [];
    return serialIds
        .map(id => Number(id))
        .filter(id => Number.isInteger(id) && id > 0);
};

// ==========================================
// PROCESS A NEW SALE (POS Checkout)
// POST /api/sales/checkout (and POST /api/sales)
// ==========================================
exports.checkout = async (req, res, next) => {
    const {
        items,
        cart,
        payment_method,
        paymentMethod,
        tendered_amount,
        tenderedAmount,
        payment_reference,
        paymentReference,
        customer_name,
        notes
    } = req.body;

    const cartItems = items || cart || [];
    const rawMethod = (payment_method || paymentMethod || 'Cash').trim();
    const methodUpper = rawMethod.toUpperCase();
    let method = 'Cash';
    if (methodUpper === 'GCASH') method = 'GCash';
    else if (methodUpper === 'CARD') method = 'Card';
    else if (methodUpper === 'SPLIT' || methodUpper === 'CASH + GCASH') method = 'Split';
    else if (methodUpper === 'REPLACEMENT' || methodUpper === 'SWAP') method = 'Replacement';
    else if (methodUpper === 'EXCHANGE') method = 'Exchange';
    else method = 'Cash';

    const rawTendered = tendered_amount !== undefined ? tendered_amount : tenderedAmount;
    const refNo = (payment_reference || paymentReference || req.body.gcash_reference_no || req.body.reference_no || '').trim();
    const userId = req.user?.id;

    if (!cartItems || cartItems.length === 0) {
        return res.status(422).json({ message: 'Cart cannot be empty for checkout' });
    }

    const validMethods = ['Cash', 'GCash', 'Card', 'Split', 'Replacement', 'Exchange'];
    if (!validMethods.includes(method)) {
        return res.status(422).json({ 
            message: `Invalid payment method "${rawMethod}". Supported: ${validMethods.join(', ')}` 
        });
    }

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();

        // Ensure any unclosed past-day float is auto-closed before checking active shifts
        await closePastDayActiveFloats(connection);

        // Invariant: Non-admin staff MUST have an active cash float assigned by Admin for today
        if (req.user && String(req.user.role).toLowerCase() !== 'admin') {
            const [activeFloats] = await connection.query(
                `SELECT id, starting_cash, current_cash_balance, cash_sales, change_given, sales_count, expected_cash 
                 FROM cash_floats 
                 WHERE (staff_id = ? OR staff_username = ?) 
                   AND status = 'ACTIVE' 
                 ORDER BY assigned_at DESC LIMIT 1 FOR UPDATE`,
                [userId, req.user.username || '']
            );

            if (activeFloats.length === 0 || (Number(activeFloats[0].starting_cash || 0) <= 0 && Number(activeFloats[0].current_cash_balance || 0) <= 0)) {
                throw new AppValidationError(
                    'Cannot process sales: Cash drawer is ₱0.00. Starting cash float has not been assigned by Admin for this shift. Please request the Admin to assign starting cash in Cash Float Management.'
                );
            }
        }

        // 1. Group cart lines:
        // - Non-serialized lines with identical product_id are merged.
        // - Serialized lines are grouped by product_id AND unique serial_id(s) so distinct serial choices remain separate line items.
        const mergedMap = new Map();
        const totalRequestedByProduct = new Map();

        for (const item of cartItems) {
            const productId = Number(item.product_id || item.productId || item.itemId || item.item_id);
            if (!productId || !Number.isInteger(productId) || productId <= 0) {
                throw new AppValidationError('A valid item/product ID is required for each cart line');
            }
            const qty = Number(item.quantity ?? item.qty);
            if (!Number.isInteger(qty) || qty <= 0) {
                throw new AppValidationError(`Invalid quantity (${item.quantity ?? item.qty}) for item ID ${productId}`);
            }
            const serialIds = normalizeSerialIds(item.serial_ids || item.serialIds);

            const groupKey = serialIds.length > 0
                ? `${productId}_${[...serialIds].sort((a, b) => a - b).join('_')}`
                : `${productId}`;

            if (mergedMap.has(groupKey)) {
                const existing = mergedMap.get(groupKey);
                existing.quantity += qty;
            } else {
                mergedMap.set(groupKey, {
                    ...item,
                    product_id: productId,
                    quantity: qty,
                    serial_ids: serialIds
                });
            }

            totalRequestedByProduct.set(
                productId,
                (totalRequestedByProduct.get(productId) || 0) + qty
            );
        }

        // Sort cart lines by product_id to prevent lock-order deadlocks
        const sortedLines = Array.from(mergedMap.values()).sort((a, b) => a.product_id - b.product_id);

        // 2. Lock each product uniquely and validate total stock requested across all lines
        const uniqueProductIds = Array.from(totalRequestedByProduct.keys()).sort((a, b) => a - b);
        const lockedProductMap = new Map();

        for (const prodId of uniqueProductIds) {
            const [productRows] = await connection.query(
                `SELECT id, part_number, sku, name, brand, size, stock, current_stock, selling_price, retail_price, cost_price, is_serialized
                 FROM products
                 WHERE id = ? AND is_active = true
                 FOR UPDATE`,
                [prodId]
            );

            if (productRows.length === 0) {
                throw new AppValidationError(`Item ID ${prodId} not found or is currently inactive`);
            }

            const product = productRows[0];
            const currentStock = Number(
                product.current_stock !== null && product.current_stock !== undefined && (product.current_stock > 0 || (product.stock ?? 0) <= 0)
                    ? product.current_stock
                    : (product.stock ?? 0)
            );
            const totalRequested = totalRequestedByProduct.get(prodId);

            if (currentStock < totalRequested) {
                throw new AppValidationError(`Insufficient stock for ${product.name} (SKU: ${product.sku || product.part_number}). On hand: ${currentStock}, Requested: ${totalRequested}`);
            }

            lockedProductMap.set(prodId, product);
        }

        // 3. Validate line items and tally totals in integer centavos to eliminate floating-point drift
        let totalAmountCentavos = 0;
        const validatedItems = [];

        for (const item of sortedLines) {
            const productId = item.product_id;
            const qty = item.quantity;
            const serialIds = item.serial_ids;
            const product = lockedProductMap.get(productId);
            const serialized = normalizeBoolean(product.is_serialized);

            // Serial validation (supports single serial lot with quantity, or multi-serial selections)
            if (serialized) {
                if (serialIds.length === 0) {
                    throw new AppValidationError(`Serial selection is required for ${product.name}`);
                }
                const uniqueSerialIds = [...new Set(serialIds)];

                if (uniqueSerialIds.length === 1) {
                    const [serialRows] = await connection.query(
                        `SELECT id, serial_number, quantity, status FROM product_serials
                         WHERE product_id = ? AND id = ? AND (status = 'available' OR status IS NULL)
                         FOR UPDATE`,
                        [productId, uniqueSerialIds[0]]
                    );

                    if (serialRows.length === 0) {
                        throw new AppValidationError(`Selected serial number for ${product.name} is no longer available or already sold.`);
                    }
                    const availableLotQty = Number(serialRows[0].quantity || 0);
                    if (availableLotQty < qty) {
                        throw new AppValidationError(`Insufficient stock for serial ${serialRows[0].serial_number} (available: ${availableLotQty}, requested: ${qty}).`);
                    }
                } else {
                    const placeholders = uniqueSerialIds.map(() => '?').join(', ');
                    const [serialRows] = await connection.query(
                        `SELECT id, serial_number, quantity, status FROM product_serials
                         WHERE product_id = ? AND id IN (${placeholders}) AND (status = 'available' OR status IS NULL)
                         FOR UPDATE`,
                        [productId, ...uniqueSerialIds]
                    );

                    if (serialRows.length !== uniqueSerialIds.length) {
                        throw new AppValidationError(`One or more selected serial numbers for ${product.name} are no longer available or already sold.`);
                    }
                }
            } else if (serialIds.length > 0) {
                throw new AppValidationError(`Serial numbers cannot be assigned to non-serialized product ${product.name}`);
            }

            const unitPrice = Number(product.selling_price || product.retail_price || item.price || item.unit_price || 0.00);
            const unitPriceCentavos = Math.round(unitPrice * 100);
            const lineSubtotalCentavos = unitPriceCentavos * qty;
            totalAmountCentavos += lineSubtotalCentavos;

            validatedItems.push({
                product_id: productId,
                part_number: product.part_number,
                sku: product.sku || product.part_number,
                product_name: product.name,
                brand: product.brand,
                size: product.size,
                quantity: qty,
                unit_price: unitPrice,
                subtotal: (lineSubtotalCentavos / 100),
                is_serialized: serialized,
                serial_ids: serialIds,
                cost_price: Number(product.cost_price || 0.00)
            });
        }

        // 3. Process Transaction Discount (Flat Amount or Percentage-derived)
        const rawDiscount = req.body.discount_amount !== undefined 
            ? req.body.discount_amount 
            : (req.body.discountAmount !== undefined ? req.body.discountAmount : (req.body.discount !== undefined ? req.body.discount : 0));
        
        const grossSubtotalCentavos = totalAmountCentavos;
        const grossSubtotal = grossSubtotalCentavos / 100;
        const discountCentavos = Math.min(grossSubtotalCentavos, Math.round(Math.max(0, Number(rawDiscount) || 0) * 100));

        // Safeguard: Discount cannot exceed profit margin or drop final price below total cost price (puhunan)
        const totalCostCentavos = validatedItems.reduce(
            (sum, it) => sum + Math.round(Number(it.cost_price || 0) * it.quantity * 100),
            0
        );
        const maxDiscountCentavos = Math.max(0, grossSubtotalCentavos - totalCostCentavos);

        if (discountCentavos > maxDiscountCentavos) {
            throw new AppValidationError(
                `Discount exceeds allowable limit / below cost. Final total cannot drop below item cost (puhunan: ₱${(totalCostCentavos / 100).toFixed(2)}). Maximum allowable discount is ₱${(maxDiscountCentavos / 100).toFixed(2)}.`
            );
        }

        // Security: Non-admin cashiers must supply a valid single-use Admin PIN/OTP discount approval token
        const callerRole = (req.user?.role || '').toLowerCase();
        if (discountCentavos > 0 && callerRole !== 'admin') {
            const discountToken = req.body.discount_approval_token || req.body.discountApprovalToken;
            if (!discountToken || typeof discountToken !== 'string') {
                await connection.rollback();
                return res.status(403).json({
                    message: 'Admin approval token required to apply a POS discount.'
                });
            }
            let decodedDiscount;
            try {
                decodedDiscount = jwt.verify(discountToken, process.env.JWT_SECRET);
            } catch (tokenErr) {
                await connection.rollback();
                return res.status(403).json({
                    message: 'Discount approval token is invalid or expired. Please request Admin approval again.'
                });
            }
            if (
                decodedDiscount.purpose !== 'pos_discount' ||
                !decodedDiscount.jti ||
                Number(decodedDiscount.cashier_id) !== Number(userId)
            ) {
                await connection.rollback();
                return res.status(403).json({
                    message: 'Discount approval token is not authorized for this cashier session.'
                });
            }
            const authorizedVal = Number(decodedDiscount.discount_value || 0);
            const authorizedMaxCentavos = (decodedDiscount.discount_type === 'percent' || decodedDiscount.discount_type === 'percentage')
                ? Math.round((grossSubtotalCentavos * authorizedVal) / 100)
                : Math.round(authorizedVal * 100);
            if (discountCentavos > authorizedMaxCentavos + 1) {
                await connection.rollback();
                return res.status(403).json({
                    message: 'Discount amount exceeds the Admin-approved value.'
                });
            }
            try {
                await connection.query(
                    'INSERT INTO revoked_tokens (jti, user_id, expires_at) VALUES (?, ?, FROM_UNIXTIME(?))',
                    [decodedDiscount.jti, userId, Number(decodedDiscount.exp) || Math.floor(Date.now() / 1000) + 900]
                );
            } catch (consumeErr) {
                if (consumeErr.code === 'ER_DUP_ENTRY') {
                    await connection.rollback();
                    return res.status(403).json({
                        message: 'Discount approval token has already been used. Please request a fresh Admin approval.'
                    });
                }
                throw consumeErr;
            }
        }

        const finalTotalCentavos = Math.max(0, grossSubtotalCentavos - discountCentavos);
        const discountAmount = discountCentavos / 100;
        const totalAmount = finalTotalCentavos / 100;
        totalAmountCentavos = finalTotalCentavos; // Invariant: Payment validations evaluate against discounted total amount

        // 4. Enforce Payment Invariants (tally in integer centavos)
        let tenderedCentavos = 0;
        let changeDueCentavos = 0;
        let cashAmountCentavos = null;
        let gcashAmountCentavos = null;
        let formattedRef = null;

        if (method === 'Cash') {
            if (rawTendered === null || rawTendered === undefined || rawTendered === '') {
                throw new AppValidationError('A valid numeric cash amount tendered is required');
            }
            const numericTendered = Number(rawTendered);
            if (!Number.isFinite(numericTendered) || numericTendered < 0) {
                throw new AppValidationError('A valid numeric cash amount tendered is required');
            }
            tenderedCentavos = Math.round(numericTendered * 100);
            // Strict invariant: Cash tendered must be greater than or equal to total amount in centavos (no shortfall allowance)
            if (tenderedCentavos < totalAmountCentavos) {
                throw new AppValidationError(
                    `Insufficient cash tendered. Total: ₱${totalAmount.toFixed(2)}, Tendered: ₱${(tenderedCentavos / 100).toFixed(2)}`
                );
            }
            changeDueCentavos = tenderedCentavos - totalAmountCentavos;
            cashAmountCentavos = totalAmountCentavos;
            gcashAmountCentavos = 0;
        } else if (method === 'GCash') {
            // Invariant: GCash requires exact amount, zero change, and valid 13-digit reference number (e.g. 8047 181 819162)
            tenderedCentavos = totalAmountCentavos;
            changeDueCentavos = 0;
            cashAmountCentavos = 0;
            gcashAmountCentavos = totalAmountCentavos;

            const cleanDigits = refNo.replace(/\D/g, '');
            if (!cleanDigits || cleanDigits.length !== 13) {
                throw new AppValidationError('GCash payment requires a valid 13-digit reference number (e.g. 8047 181 819162)');
            }
            formattedRef = `${cleanDigits.slice(0, 4)} ${cleanDigits.slice(4, 7)} ${cleanDigits.slice(7)}`;

            // Invariant: GCash reference number must be unique across all sales (checks both formatted and unformatted)
            const [existingSales] = await connection.query(
                'SELECT id, order_number FROM sales WHERE payment_reference = ? OR REPLACE(payment_reference, " ", "") = ? LIMIT 1',
                [formattedRef, cleanDigits]
            );
            if (existingSales.length > 0) {
                throw new AppValidationError(
                    `GCash reference already used: "${formattedRef}" has already been used on order ${existingSales[0].order_number || ('#' + existingSales[0].id)}`
                );
            }
        } else if (method === 'Split') {
            const rawCash = req.body.cash_amount !== undefined ? req.body.cash_amount : req.body.cashAmount;
            const rawGcash = req.body.gcash_amount !== undefined ? req.body.gcash_amount : req.body.gcashAmount;
            const rawCashTendered = rawTendered !== undefined && rawTendered !== '' ? rawTendered : rawCash;

            const numCash = Number(rawCash);
            const numGcash = Number(rawGcash);
            const numCashTendered = Number(rawCashTendered);

            if (!Number.isFinite(numCash) || numCash <= 0) {
                throw new AppValidationError('A valid numeric cash portion is required for split payment');
            }
            if (!Number.isFinite(numGcash) || numGcash <= 0) {
                throw new AppValidationError('A valid numeric GCash portion is required for split payment');
            }
            if (!Number.isFinite(numCashTendered) || numCashTendered < numCash) {
                throw new AppValidationError(`Cash tendered must be at least the cash portion (₱${numCash.toFixed(2)})`);
            }

            cashAmountCentavos = Math.round(numCash * 100);
            gcashAmountCentavos = Math.round(numGcash * 100);
            const cashTenderedCentavos = Math.round(numCashTendered * 100);

            if (cashAmountCentavos + gcashAmountCentavos < totalAmountCentavos) {
                throw new AppValidationError(
                    `Combined cash and GCash (₱${((cashAmountCentavos + gcashAmountCentavos) / 100).toFixed(2)}) is less than total amount (₱${totalAmount.toFixed(2)})`
                );
            }

            const cleanDigits = refNo.replace(/\D/g, '');
            if (!cleanDigits || cleanDigits.length !== 13) {
                throw new AppValidationError('GCash reference number of exactly 13 digits is required for the GCash portion (e.g. 8047 181 819162)');
            }
            formattedRef = `${cleanDigits.slice(0, 4)} ${cleanDigits.slice(4, 7)} ${cleanDigits.slice(7)}`;

            // Invariant: GCash reference number must be unique across all sales
            const [existingSales] = await connection.query(
                'SELECT id, order_number FROM sales WHERE payment_reference = ? OR REPLACE(payment_reference, " ", "") = ? LIMIT 1',
                [formattedRef, cleanDigits]
            );
            if (existingSales.length > 0) {
                throw new AppValidationError(
                    `GCash reference already used: "${formattedRef}" has already been used on order ${existingSales[0].order_number || ('#' + existingSales[0].id)}`
                );
            }

            tenderedCentavos = cashTenderedCentavos + gcashAmountCentavos;
            changeDueCentavos = cashTenderedCentavos - cashAmountCentavos;
        } else {
            // Card or other electronic payments
            tenderedCentavos = totalAmountCentavos;
            changeDueCentavos = 0;
        }

        // Invariant: If cash change is required, verify that the physical cash drawer has sufficient balance
        if (changeDueCentavos > 0) {
            const changeDuePesos = changeDueCentavos / 100;
            const [drawerRows] = await connection.query(
                `SELECT id, current_cash_balance FROM cash_floats 
                 WHERE (staff_id = ? OR staff_username = ? OR id = (SELECT id FROM (SELECT id FROM cash_floats WHERE status = 'ACTIVE' ORDER BY assigned_at DESC LIMIT 1) as t))
                   AND status = 'ACTIVE' 
                 ORDER BY assigned_at DESC LIMIT 1 FOR UPDATE`,
                [userId, req.user?.username || '']
            );
            if (drawerRows.length > 0) {
                const currentDrawerCash = Number(drawerRows[0].current_cash_balance || 0);
                if (changeDuePesos > currentDrawerCash) {
                    throw new AppValidationError(
                        `Cannot process cash sale: Change required (₱${changeDuePesos.toFixed(2)}) exceeds available drawer cash (₱${currentDrawerCash.toFixed(2)}). Please replenish drawer panukli or pay via exact cash / GCash.`
                    );
                }
            }
        }

        const finalTendered = tenderedCentavos / 100;
        const finalChangeDue = changeDueCentavos / 100;
        const finalCashAmount = method === 'Cash' ? totalAmount : (method === 'Split' && cashAmountCentavos !== null ? (cashAmountCentavos / 100) : 0.00);
        const finalGcashAmount = method === 'GCash' ? totalAmount : (method === 'Split' && gcashAmountCentavos !== null ? (gcashAmountCentavos / 100) : 0.00);
        const paymentReferenceToSave = (method === 'Cash') ? null : (formattedRef || refNo || null);

        // 5. Philippine 12% Value Added Tax (VAT-Inclusive Retail Model on Final Discounted Total)
        const vatableAmount = Math.round((totalAmount / 1.12) * 100) / 100;
        const taxAmount = Math.round((totalAmount - vatableAmount) * 100) / 100;
        const custName = (req.body.customer_name || req.body.customerName || 'Walk-in Customer').trim();
        const custAddr = (req.body.customer_address || req.body.customerAddress || '').trim() || null;

        // Insert single source of truth sales record first to obtain atomic auto-increment ID
        let saleId;
        try {
            const [saleResult] = await connection.query(
                `INSERT INTO sales (
                    user_id, total_amount, subtotal_amount, discount_amount, tax_amount, tendered_amount, change_due, payment_method, order_number, payment_reference, sale_date, cash_amount, gcash_amount, status, customer_name, customer_address
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NOW(), ?, ?, 'SOLD', ?, ?)`,
                [userId, totalAmount, grossSubtotal, discountAmount, taxAmount, finalTendered, finalChangeDue, method, paymentReferenceToSave, finalCashAmount, finalGcashAmount, custName, custAddr]
            );
            saleId = saleResult.insertId;
        } catch (saleErr) {
            console.warn('[Sale Insert Fallback]:', saleErr.message);
            const [fallbackSale] = await connection.query(
                `INSERT INTO sales (
                    user_id, total_amount, subtotal_amount, tendered_amount, change_due, payment_method, order_number, payment_reference, sale_date, status, customer_name
                ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NOW(), 'SOLD', ?)`,
                [userId, totalAmount, grossSubtotal, finalTendered, finalChangeDue, method, paymentReferenceToSave, custName]
            );
            saleId = fallbackSale.insertId;
        }

        // 5. Generate deterministic, collision-free order_no from saleId (SO-YYYY-NNNN)
        const year = new Date().getFullYear();
        const orderNo = `SO-${year}-${String(saleId).padStart(4, '0')}`;
        await connection.query('UPDATE sales SET order_number = ? WHERE id = ?', [orderNo, saleId]);

        // 6. Insert line items into sale_items and call applyMovement (SALE) atomically for each line
        for (const item of validatedItems) {
            let saleItemId;
            try {
                const [saleItemResult] = await connection.query(
                    `INSERT INTO sale_items (
                        sale_id, product_id, part_number, product_name, brand, size, quantity, price, cost_price, subtotal,
                        unit_cost_snapshot, retail_price_snapshot, unit_price_snapshot
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        saleId,
                        item.product_id,
                        item.part_number || item.sku || 'N/A',
                        item.product_name || 'Motorcycle Part',
                        item.brand || 'Generic',
                        item.size || 'Standard',
                        item.quantity,
                        item.unit_price || 0.00,
                        item.cost_price || 0.00,
                        item.subtotal || 0.00,
                        item.cost_price || 0.00,
                        item.unit_price || 0.00,
                        item.unit_price || 0.00
                    ]
                );
                saleItemId = saleItemResult.insertId;
            } catch (siErr) {
                const [fallbackResult] = await connection.query(
                    `INSERT INTO sale_items (
                        sale_id, product_id, product_name, quantity, price, subtotal
                    ) VALUES (?, ?, ?, ?, ?, ?)`,
                    [
                        saleId,
                        item.product_id,
                        item.product_name || 'Motorcycle Part',
                        item.quantity,
                        item.unit_price || 0.00,
                        item.subtotal || 0.00
                    ]
                );
                saleItemId = fallbackResult.insertId;
            }

            // Handle Serials if serialized
            let primarySerialId = null;
            if (item.is_serialized && item.serial_ids.length > 0) {
                primarySerialId = item.serial_ids[0];
                try {
                    if (item.serial_ids.length === 1) {
                        const targetSerialId = item.serial_ids[0];
                        const [sRows] = await connection.query(
                            'SELECT quantity FROM product_serials WHERE id = ?',
                            [targetSerialId]
                        );
                        const currentLotQty = Number(sRows[0]?.quantity || 0);
                        const newLotQty = Math.max(0, currentLotQty - item.quantity);
                        const newLotStatus = newLotQty === 0 ? 'sold' : 'available';

                        await connection.query(
                            'UPDATE product_serials SET quantity = ?, status = ? WHERE id = ?',
                            [newLotQty, newLotStatus, targetSerialId]
                        );

                        await connection.query(
                            'INSERT INTO sale_item_serials (sale_item_id, serial_id, quantity) VALUES (?, ?, ?)',
                            [saleItemId, targetSerialId, item.quantity]
                        );
                    } else {
                        for (const sId of item.serial_ids) {
                            await connection.query(
                                "UPDATE product_serials SET quantity = GREATEST(0, quantity - 1), status = IF(quantity <= 1, 'sold', 'available') WHERE id = ?",
                                [sId]
                            );
                            await connection.query(
                                'INSERT INTO sale_item_serials (sale_item_id, serial_id, quantity) VALUES (?, ?, 1)',
                                [saleItemId, sId]
                            );
                        }
                    }
                } catch (serialErr) {
                    console.warn('[Checkout Serial Warning]:', serialErr.message);
                }
            }

            // Deduct inventory and log SALE row via inventoryService atomically
            await applyMovement(connection, {
                itemId: item.product_id,
                serialId: primarySerialId,
                transactionType: 'SALE',
                quantityChange: -item.quantity,
                referenceNo: orderNo,
                referenceType: 'SALE',
                referenceId: saleId,
                unitCost: item.cost_price,
                remarks: `POS Sale: ${orderNo} (${item.quantity}x ${item.product_name})`,
                createdBy: userId
            });
        }

        // ==========================================
        // CASH FLOAT POS INTEGRATION (REAL-TIME DRAWER BALANCE)
        // Formula: Current Cash Balance = Previous Balance + Cash Received - Change Given
        // ==========================================
        if (userId) {
            try {
                const [activeFloats] = await connection.query(
                    `SELECT id, starting_cash, current_cash_balance, cash_sales, change_given, sales_count, expected_cash 
                     FROM cash_floats 
                     WHERE (staff_id = ? OR staff_username = ?) 
                       AND status = 'ACTIVE' 
                     ORDER BY assigned_at DESC LIMIT 1 FOR UPDATE`,
                    [userId, req.user?.username || '']
                );

                if (activeFloats.length > 0) {
                    const activeFloat = activeFloats[0];
                    let netCashAdded = 0;
                    let cashSalePortion = 0;
                    let gcashSalePortion = 0;
                    let changeDeducted = 0;

                    if (method === 'Cash') {
                        // Cash Received = finalTendered, Change Given = finalChangeDue
                        // Net cash retained in drawer = finalTendered - finalChangeDue (= totalAmount)
                        netCashAdded = finalTendered - finalChangeDue;
                        cashSalePortion = totalAmount;
                        changeDeducted = finalChangeDue;
                    } else if (method === 'GCash') {
                        gcashSalePortion = totalAmount;
                    } else if (method === 'Split') {
                        // Split payment: Cash part received adds to drawer, change given deducts
                        const cashPart = finalCashAmount || 0;
                        changeDeducted = finalChangeDue;
                        netCashAdded = cashPart;
                        cashSalePortion = cashPart;
                        gcashSalePortion = finalGcashAmount || 0;
                    }

                    const prevBalance = Number(activeFloat.current_cash_balance || 0);
                    const newBalance = Math.round((prevBalance + netCashAdded) * 100) / 100;

                    await connection.query(
                        `UPDATE cash_floats SET 
                            current_cash_balance = ?,
                            expected_cash = ?,
                            cash_sales = cash_sales + ?,
                            gcash_sales = COALESCE(gcash_sales, 0) + ?,
                            change_given = change_given + ?,
                            sales_count = sales_count + 1
                         WHERE id = ?`,
                        [newBalance, newBalance, cashSalePortion, gcashSalePortion, changeDeducted, activeFloat.id]
                    );

                    if (netCashAdded !== 0 || changeDeducted > 0) {
                        await logCashMovement(connection, {
                            cashFloatId: activeFloat.id,
                            staffId: userId,
                            staffUsername: req.user.username,
                            movementType: 'CASH_SALE',
                            amount: netCashAdded,
                            balanceBefore: prevBalance,
                            balanceAfter: newBalance,
                            referenceId: orderNo,
                            notes: `Sale ${orderNo} (${method}): cash received ₱${finalTendered.toFixed(2)}, change given ₱${finalChangeDue.toFixed(2)}`
                        });
                    }
                }
            } catch (floatErr) {
                console.warn('[Checkout Cash Float Warning]:', floatErr.message);
            }
        }

        await connection.commit();

        try {
            await auditService.log({
                userId,
                userName: req.user?.username || 'Staff',
                userRole: req.user?.role || 'cashier',
                ipAddress: req.ip || req.connection?.remoteAddress,
                module: 'Sales & POS',
                actionType: 'Sale Completed',
                entityType: 'sale',
                entityId: String(saleId),
                referenceId: orderNo,
                newValue: `Order ${orderNo}: ₱${totalAmount.toFixed(2)} (${method}) - ${validatedItems.length} item(s)`,
                reason: `Completed POS Sale ${orderNo} paid via ${method}`
            });
        } catch (auditErr) {
            console.error('[Sales Audit Log Warning]:', auditErr.message);
        }

        const orderSummary = {
            id: saleId,
            order_number: orderNo,
            order_no: orderNo,
            sale_id: saleId,
            payment_method: method,
            subtotal: grossSubtotal,
            subtotal_amount: grossSubtotal,
            discount: discountAmount,
            discount_amount: discountAmount,
            total_amount: totalAmount,
            vatable_amount: vatableAmount,
            tax_amount: taxAmount,
            vat_amount: taxAmount,
            vat_rate: '12%',
            vat_exempt_amount: 0.00,
            zero_rated_amount: 0.00,
            customer_name: custName,
            customer_address: custAddr,
            tendered_amount: finalTendered,
            change_due: finalChangeDue,
            payment_reference: paymentReferenceToSave,
            cash_amount: finalCashAmount,
            gcash_amount: finalGcashAmount,
            cashier: req.user?.username || 'Staff',
            cashier_username: req.user?.username || 'Staff',
            cashier_name: req.user?.full_name || req.user?.username || 'Staff',
            cashier_id: userId,
            items: validatedItems
        };

        res.status(201).json({
            message: 'Transaction completed successfully.',
            id: saleId,
            order_no: orderNo,
            order_number: orderNo,
            sale_id: saleId,
            payment_method: method,
            subtotal: grossSubtotal,
            subtotal_amount: grossSubtotal,
            discount: discountAmount,
            discount_amount: discountAmount,
            total_amount: totalAmount,
            vatable_amount: vatableAmount,
            tax_amount: taxAmount,
            vat_amount: taxAmount,
            vat_rate: '12%',
            vat_exempt_amount: 0.00,
            zero_rated_amount: 0.00,
            customer_name: custName,
            customer_address: custAddr,
            tendered_amount: finalTendered,
            change_due: finalChangeDue,
            payment_reference: paymentReferenceToSave,
            cash_amount: finalCashAmount,
            gcash_amount: finalGcashAmount,
            cashier: req.user?.username || 'Staff',
            cashier_username: req.user?.username || 'Staff',
            cashier_name: req.user?.full_name || req.user?.username || 'Staff',
            cashier_id: userId,
            items: validatedItems,
            order: orderSummary
        });

    } catch (err) {
        await connection.rollback();
        console.error('[Sales Checkout Error]:', err);
        const rawMsg = String(err.message || err.sqlMessage || '').toLowerCase();
        const isDuplicatePaymentRef = (err.code === 'ER_DUP_ENTRY' || err.errno === 1062) && 
            (rawMsg.includes('payment_reference') || rawMsg.includes('uq_sales_payment_reference') || Boolean(paymentReferenceToSave));
        if (isDuplicatePaymentRef) {
            return res.status(422).json({
                error: 'Unprocessable Entity',
                message: 'Payment reference already used: this reference has already been used on another transaction.'
            });
        }
        next(err);
    } finally {
        connection.release();
    }
};

// Aliased for route compatibility
exports.createSale = exports.checkout;

// ==========================================
// GET ALL SALES (For Transactions Page)
// ==========================================
exports.getSales = async (req, res, next) => {
    const userId = req.user?.id;
    const role = req.user?.role;

    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 20));
        const offset = (page - 1) * limit;

        const whereClauses = [];
        const whereParams = [];

        const isAdmin = String(req.user?.role || '').toLowerCase() === 'admin';
        if (!isAdmin) {
            whereClauses.push('s.user_id = ?');
            whereParams.push(userId);
        } else if (req.query.selfOnly === 'true') {
            whereClauses.push('s.user_id = ?');
            whereParams.push(userId);
        } else if (req.query.user && req.query.user !== 'ALL') {
            if (Number.isInteger(Number(req.query.user))) {
                whereClauses.push('s.user_id = ?');
                whereParams.push(Number(req.query.user));
            } else {
                whereClauses.push('s.user_id IN (SELECT id FROM users WHERE username = ?)');
                whereParams.push(req.query.user);
            }
        } else if (req.query.cashier && req.query.cashier !== 'ALL') {
            whereClauses.push('s.user_id IN (SELECT id FROM users WHERE username = ?)');
            whereParams.push(req.query.cashier);
        }





        if (!req.query.startDate && !req.query.endDate && req.query.date) {
            const dateField = (req.query.filterType && ['VOID', 'VOIDED'].includes(req.query.filterType.toUpperCase()))
                ? 'COALESCE(s.voided_at, s.sale_date)'
                : 's.sale_date';
            if (req.query.date.toLowerCase() === 'today') {
                whereClauses.push(`(DATE(CONVERT_TZ(${dateField}, '+00:00', '+08:00')) = DATE(CONVERT_TZ(NOW(), '+00:00', '+08:00')) OR DATE(${dateField}) = CURDATE())`);
            } else {
                whereClauses.push(`(DATE(CONVERT_TZ(${dateField}, '+00:00', '+08:00')) = ? OR DATE(${dateField}) = ?)`);
                whereParams.push(req.query.date, req.query.date);
            }
        }

        if (req.query.startDate) {
            const dateField = (req.query.filterType && ['VOID', 'VOIDED'].includes(req.query.filterType.toUpperCase()))
                ? 'COALESCE(s.voided_at, s.sale_date)'
                : 's.sale_date';
            whereClauses.push(`(DATE(CONVERT_TZ(${dateField}, '+00:00', '+08:00')) >= ? OR DATE(${dateField}) >= ?)`);
            whereParams.push(req.query.startDate, req.query.startDate);
        }

        if (req.query.endDate) {
            const dateField = (req.query.filterType && ['VOID', 'VOIDED'].includes(req.query.filterType.toUpperCase()))
                ? 'COALESCE(s.voided_at, s.sale_date)'
                : 's.sale_date';
            whereClauses.push(`(DATE(CONVERT_TZ(${dateField}, '+00:00', '+08:00')) <= ? OR DATE(${dateField}) <= ?)`);
            whereParams.push(req.query.endDate, req.query.endDate);
        }

        if (req.query.status && req.query.status !== 'ALL') {
            if (req.query.status === 'REFUNDED') {
                whereClauses.push("s.status IN ('REFUNDED', 'PARTIALLY_REFUNDED')");
            } else if (req.query.status === 'SOLD' || req.query.status === 'COMPLETED') {
                whereClauses.push("s.status IN ('SOLD', 'COMPLETED')");
            } else {
                whereClauses.push("s.status = ?");
                whereParams.push(req.query.status);
            }
        }

        if (req.query.paymentMethod && req.query.paymentMethod !== 'ALL') {
            const pm = req.query.paymentMethod.toUpperCase();
            if (pm === 'CASH') {
                whereClauses.push("(UPPER(s.payment_method) = 'CASH' OR (UPPER(s.payment_method) = 'SPLIT' AND s.cash_amount > 0))");
            } else if (pm === 'GCASH') {
                whereClauses.push("(UPPER(s.payment_method) = 'GCASH' OR (UPPER(s.payment_method) = 'SPLIT' AND s.gcash_amount > 0))");
            } else {
                whereClauses.push("UPPER(s.payment_method) = ?");
                whereParams.push(pm);
            }
        }

        if (req.query.filterType && req.query.filterType !== 'ALL') {
            const ft = req.query.filterType.toUpperCase();
            if (ft === 'CASH') {
                whereClauses.push("(UPPER(s.payment_method) = 'CASH' OR (UPPER(s.payment_method) = 'SPLIT' AND s.cash_amount > 0))");
            } else if (ft === 'GCASH') {
                whereClauses.push("(UPPER(s.payment_method) = 'GCASH' OR (UPPER(s.payment_method) = 'SPLIT' AND s.gcash_amount > 0))");
            } else if (ft === 'REFUND' || ft === 'REFUNDED') {
                whereClauses.push("s.status IN ('REFUNDED', 'PARTIALLY_REFUNDED')");
            } else if (ft === 'VOID' || ft === 'VOIDED') {
                whereClauses.push("(s.status = 'VOIDED' OR s.status = 'voided' OR s.voided_at IS NOT NULL)");
            } else if (ft === 'DISCOUNT' || ft === 'DISCOUNTS') {
                whereClauses.push("COALESCE(s.discount_amount, 0) > 0");
            } else if (ft === 'SWAP' || ft === 'REPLACEMENT' || ft === 'EXCHANGE' || ft === 'REPLACED') {
                whereClauses.push("(EXISTS (SELECT 1 FROM item_swaps sw WHERE sw.sale_id = s.id OR sw.order_number = s.order_number) OR UPPER(s.payment_method) LIKE '%REPLACE%' OR UPPER(s.payment_method) LIKE '%SWAP%')");
            }
        }

        if (req.query.search && req.query.search.trim()) {
            const rawSearch = req.query.search.trim();
            const searchPattern = `%${rawSearch}%`;
            const searchId = Number(rawSearch);

            if (Number.isInteger(searchId) && searchId > 0) {
                whereClauses.push(`(
                    s.id = ? 
                    OR s.order_number LIKE ? 
                    OR s.payment_reference LIKE ?
                    OR EXISTS (
                        SELECT 1 FROM users u_s WHERE u_s.id = s.user_id AND u_s.username LIKE ?
                    )
                    OR EXISTS (
                        SELECT 1 FROM sale_items si_s 
                        WHERE si_s.sale_id = s.id 
                        AND (
                            si_s.product_name LIKE ? 
                            OR si_s.part_number LIKE ? 
                            OR si_s.brand LIKE ? 
                            OR si_s.size LIKE ?
                        )
                    )
                )`);
                whereParams.push(
                    searchId,
                    searchPattern,
                    searchPattern,
                    searchPattern,
                    searchPattern,
                    searchPattern,
                    searchPattern,
                    searchPattern
                );
            } else {
                whereClauses.push(`(
                    s.order_number LIKE ? 
                    OR s.payment_reference LIKE ?
                    OR EXISTS (
                        SELECT 1 FROM users u_s WHERE u_s.id = s.user_id AND u_s.username LIKE ?
                    )
                    OR EXISTS (
                        SELECT 1 FROM sale_items si_s 
                        WHERE si_s.sale_id = s.id 
                        AND (
                            si_s.product_name LIKE ? 
                            OR si_s.part_number LIKE ? 
                            OR si_s.brand LIKE ? 
                            OR si_s.size LIKE ?
                        )
                    )
                )`);
                whereParams.push(
                    searchPattern,
                    searchPattern,
                    searchPattern,
                    searchPattern,
                    searchPattern,
                    searchPattern,
                    searchPattern
                );
            }
        }

        const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

        let orderSQL = 's.sale_date DESC, s.id DESC';
        if (req.query.sortBy === 'oldest') {
            orderSQL = 's.sale_date ASC, s.id ASC';
        } else if (req.query.sortBy === 'highest') {
            orderSQL = 's.total_amount DESC, s.id DESC';
        }

        // High-performance count query
        const countQuery = `SELECT COUNT(*) AS total FROM sales s ${whereSQL}`;
        const [countRows] = await db.query(countQuery, whereParams);
        const total = countRows[0]?.total || 0;

        // Subquery-optimized pagination: paginate sales first, then join users & aggregated sale_items
        const dataQuery = `
            SELECT s.id, COALESCE(s.order_number, CONCAT('SO-', s.id)) AS order_number,
                   s.total_amount, s.subtotal_amount, COALESCE(s.discount_amount, 0.00) AS discount_amount,
                   s.tendered_amount, s.change_due, s.payment_method,
                   s.payment_reference, s.cash_amount, s.gcash_amount, COALESCE(NULLIF(s.status, 'COMPLETED'), 'SOLD') AS status, s.sale_date, s.sale_date AS created_at, u.username as cashier,
                   COALESCE(s.refund_amount, 0.00) AS refund_amount,
                   (SELECT COUNT(*) FROM sale_returns sr WHERE sr.sale_id = s.id) AS return_count,
                   (SELECT GROUP_CONCAT(DISTINCT sri.disposition SEPARATOR ', ') FROM sale_return_items sri JOIN sale_returns sr2 ON sr2.id = sri.sale_return_id WHERE sr2.sale_id = s.id) AS return_dispositions,
                   (SELECT COUNT(*) FROM item_swaps sw WHERE sw.sale_id = s.id OR sw.order_number = s.order_number) AS swap_count,
                   (SELECT GROUP_CONCAT(CONCAT(sw.returned_product_name, ' ➔ ', sw.new_product_name) SEPARATOR '; ') FROM item_swaps sw WHERE sw.sale_id = s.id OR sw.order_number = s.order_number) AS swap_details,
                   (SELECT sw.swap_code FROM item_swaps sw WHERE sw.sale_id = s.id OR sw.order_number = s.order_number ORDER BY sw.id DESC LIMIT 1) AS latest_swap_code,
                   (SELECT sw.customer_top_up_paid FROM item_swaps sw WHERE sw.sale_id = s.id OR sw.order_number = s.order_number ORDER BY sw.id DESC LIMIT 1) AS swap_top_up_paid,
                   (SELECT sw.payment_method FROM item_swaps sw WHERE sw.sale_id = s.id OR sw.order_number = s.order_number ORDER BY sw.id DESC LIMIT 1) AS swap_payment_method,
                   (SELECT sw.payment_reference FROM item_swaps sw WHERE sw.sale_id = s.id OR sw.order_number = s.order_number ORDER BY sw.id DESC LIMIT 1) AS swap_payment_reference,
                   COALESCE(
                       items_agg.products_included,
                       CASE 
                           WHEN s.payment_status = 'PENDING_BALANCE' OR s.order_number LIKE '%BAL%' THEN 'Balance Payment'
                           WHEN s.payment_status = 'PENDING_VERIFICATION' OR s.order_number LIKE '%GC%' THEN 'Balance Payment'
                           ELSE 'Balance Payment'
                       END
                   ) as products_included,
                   COALESCE(
                       items_agg.part_numbers,
                       CASE 
                           WHEN s.payment_status = 'PENDING_BALANCE' OR s.order_number LIKE '%BAL%' THEN 'BAL-SETTLE'
                           WHEN s.payment_status = 'PENDING_VERIFICATION' OR s.order_number LIKE '%GC%' THEN 'GCASH-VERIFY'
                           ELSE 'BAL-PAY'
                       END
                   ) as part_numbers,
                   COALESCE(
                       items_agg.part_numbers,
                       CASE 
                           WHEN s.payment_status = 'PENDING_BALANCE' OR s.order_number LIKE '%BAL%' THEN 'BAL-SETTLE'
                           WHEN s.payment_status = 'PENDING_VERIFICATION' OR s.order_number LIKE '%GC%' THEN 'GCASH-VERIFY'
                           ELSE 'BAL-PAY'
                       END
                   ) as part_number,
                   COALESCE(items_agg.category, 'Parts') as category,
                   COALESCE(items_agg.categories, 'Parts') as categories,
                   items_agg.brands,
                   items_agg.sizes,
                   COALESCE(items_agg.total_items_count, 1) as item_count
            FROM (
                SELECT s.id, s.user_id, s.order_number, s.total_amount, s.subtotal_amount, s.discount_amount, s.tendered_amount,
                       s.change_due, s.payment_method, s.payment_reference, s.payment_status, s.cash_amount, s.gcash_amount, s.status, COALESCE(s.refund_amount, 0.00) as refund_amount, s.sale_date, s.sale_date AS created_at
                FROM sales s
                ${whereSQL}
                ORDER BY ${orderSQL}
                LIMIT ? OFFSET ?
            ) s
            JOIN users u ON s.user_id = u.id
            LEFT JOIN (
                SELECT 
                    gi.sale_id,
                    GROUP_CONCAT(
                        CONCAT(gi.product_name, IF(gi.total_qty > 1, CONCAT(' ×', gi.total_qty), ''))
                        ORDER BY gi.min_id SEPARATOR ', '
                    ) as products_included,
                    GROUP_CONCAT(
                        gi.part_number
                        ORDER BY gi.min_id SEPARATOR ', '
                    ) as part_numbers,
                    GROUP_CONCAT(DISTINCT gi.category ORDER BY gi.min_id SEPARATOR ', ') as categories,
                    MIN(gi.category) as category,
                    GROUP_CONCAT(DISTINCT gi.brand ORDER BY gi.brand SEPARATOR ', ') as brands,
                    GROUP_CONCAT(DISTINCT gi.size ORDER BY gi.size SEPARATOR ', ') as sizes,
                    SUM(gi.total_qty) as total_items_count
                FROM (
                    SELECT 
                        si.sale_id,
                        si.product_name,
                        MIN(si.id) as min_id,
                        SUM(si.quantity) as total_qty,
                        COALESCE(NULLIF(MIN(si.part_number), ''), MIN(p.part_number), MIN(p.sku), 'GEN-PART') as part_number,
                        COALESCE(NULLIF(MIN(p.category), ''), 'Parts') as category,
                        MIN(si.brand) as brand,
                        MIN(si.size) as size
                    FROM sale_items si
                    LEFT JOIN products p ON p.id = si.product_id
                    GROUP BY si.sale_id, si.product_name
                ) gi
                GROUP BY gi.sale_id
            ) items_agg ON items_agg.sale_id = s.id
            ORDER BY ${orderSQL}
        `;

        const [sales] = await db.query(dataQuery, [...whereParams, limit, offset]);

        // Tag active shift status and void eligibility for each transaction
        const [activeShiftRows] = await db.query(
            "SELECT id, shift_code, assigned_at FROM cash_floats WHERE status = 'ACTIVE' ORDER BY assigned_at DESC LIMIT 1"
        );
        const activeShift = activeShiftRows[0] || null;

        for (const s of sales) {
            const isSameShift = activeShift && new Date(s.sale_date).getTime() >= (new Date(activeShift.assigned_at).getTime() - 60000);
            s.is_active_shift = Boolean(isSameShift);
            s.active_shift_code = activeShift?.shift_code || null;
            s.can_void = Boolean(isSameShift && s.status !== 'VOIDED' && s.status !== 'REFUNDED');
        }

        // Payment breakdown totals for current filters (excluding pagination)
        let summary = {
            total_revenue: 0,
            total_count: 0,
            cash_revenue: 0,
            cash_count: 0,
            gcash_revenue: 0,
            gcash_count: 0
        };
        try {
            const summaryQuery = `
                SELECT
                    COALESCE(SUM(s.total_amount), 0) AS total_revenue,
                    COUNT(s.id) AS total_count,
                    COALESCE(SUM(
                        CASE 
                            WHEN LOWER(s.payment_method) = 'cash' THEN s.total_amount
                            WHEN LOWER(s.payment_method) = 'split' THEN COALESCE(s.cash_amount, 0)
                            ELSE 0
                        END
                    ), 0) AS cash_revenue,
                    COUNT(CASE 
                        WHEN LOWER(s.payment_method) = 'cash' 
                          OR (LOWER(s.payment_method) = 'split' AND COALESCE(s.cash_amount, 0) >= COALESCE(s.gcash_amount, 0)) 
                        THEN 1 END) AS cash_count,
                    COALESCE(SUM(
                        CASE 
                            WHEN LOWER(s.payment_method) = 'gcash' THEN s.total_amount
                            WHEN LOWER(s.payment_method) = 'split' THEN COALESCE(s.gcash_amount, 0)
                            ELSE 0
                        END
                    ), 0) AS gcash_revenue,
                    COUNT(CASE 
                        WHEN LOWER(s.payment_method) = 'gcash' 
                          OR (LOWER(s.payment_method) = 'split' AND COALESCE(s.gcash_amount, 0) > COALESCE(s.cash_amount, 0)) 
                        THEN 1 END) AS gcash_count
                FROM sales s
                ${whereSQL}
            `;
            const [summaryRows] = await db.query(summaryQuery, whereParams);
            if (summaryRows && summaryRows[0]) {
                summary = {
                    total_revenue: Number(summaryRows[0].total_revenue || 0),
                    total_count: Number(summaryRows[0].total_count || 0),
                    cash_revenue: Number(summaryRows[0].cash_revenue || 0),
                    cash_count: Number(summaryRows[0].cash_count || 0),
                    gcash_revenue: Number(summaryRows[0].gcash_revenue || 0),
                    gcash_count: Number(summaryRows[0].gcash_count || 0)
                };
            }
        } catch (sumErr) {
            console.error('Error fetching sales summary:', sumErr);
        }

        res.json({
            success: true,
            data: sales,
            sales: sales,
            summary,
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (err) {
        next(err);
    }
};

// ==========================================
// GET SALE BY ID (For Receipt Printing)
// ==========================================
exports.getSaleById = async (req, res, next) => {
    const { id } = req.params;
    const userId = req.user?.id;
    const role = req.user?.role;

    try {
        let query = `
            SELECT s.id, COALESCE(s.order_number, CONCAT('SO-', s.id)) AS order_number,
                   s.total_amount, s.subtotal_amount, COALESCE(s.discount_amount, 0.00) AS discount_amount, s.tax_amount, s.customer_name, s.customer_address,
                   s.tendered_amount, s.change_due, s.payment_method,
                   s.payment_reference, s.cash_amount, s.gcash_amount, COALESCE(NULLIF(s.status, 'COMPLETED'), 'SOLD') AS status, s.sale_date, u.username as cashier
            FROM sales s
            JOIN users u ON s.user_id = u.id
            WHERE s.id = ?
        `;
        const queryParams = [id];

        // Allow authenticated staff and admin to look up sales for receipt viewing and returns
        // if (role !== 'admin') { query += ` AND s.user_id = ? `; queryParams.push(userId); }

        const [saleRows] = await db.query(query, queryParams);

        if (saleRows.length === 0) {
            return res.status(404).json({ message: 'Sale not found' });
        }

        const [items] = await db.query(`
            SELECT
                si.id,
                si.id AS sale_item_id,
                si.product_id,
                si.quantity,
                (COALESCE(si.qty_returned, 0) + COALESCE(si.qty_swapped, 0)) AS returned_quantity,
                GREATEST(0, si.quantity - COALESCE(si.qty_returned, 0) - COALESCE(si.qty_swapped, 0)) AS available_to_return,
                si.price,
                si.subtotal,
                si.part_number,
                si.product_name,
                si.brand,
                si.size,
                COALESCE(p.is_serialized, 0) AS is_serialized,
                COALESCE(
                    GROUP_CONCAT(DISTINCT ps.serial_number ORDER BY ps.serial_number SEPARATOR ', '),
                    ''
                ) AS serial_numbers,
                COALESCE(
                    GROUP_CONCAT(DISTINCT ps.id ORDER BY ps.id SEPARATOR ','),
                    ''
                ) AS serial_ids
            FROM sale_items si
            LEFT JOIN products p ON p.id = si.product_id
            LEFT JOIN sale_item_serials sis ON sis.sale_item_id = si.id
            LEFT JOIN product_serials ps ON ps.id = sis.serial_id
            WHERE si.sale_id = ?
            GROUP BY
                si.id,
                si.product_id,
                si.quantity,
                si.qty_returned,
                si.qty_swapped,
                si.price,
                si.subtotal,
                si.part_number,
                si.product_name,
                si.brand,
                si.size,
                p.is_serialized
        `, [id]);

        // Fetch any existing return records for this sale (optional on All-Sales-Final schema)
        let returns = [];
        try {
            const [returnRows] = await db.query(`
                SELECT sr.id, sr.return_number, sr.total_refund_amount, sr.refund_payment_method, sr.reason, sr.created_at, u.username as cashier
                FROM sale_returns sr
                JOIN users u ON sr.user_id = u.id
                WHERE sr.sale_id = ?
                ORDER BY sr.created_at DESC
            `, [id]);
            returns = returnRows;

            for (const ret of returns) {
                const [retItems] = await db.query(`
                    SELECT sri.*, p.name as product_name, p.part_number, p.brand, p.size
                    FROM sale_return_items sri
                    JOIN products p ON sri.product_id = p.id
                    WHERE sri.sale_return_id = ?
                `, [ret.id]);
                ret.items = retItems;
            }
        } catch (retErr) {
            console.warn('Skipping sale_returns lookup:', retErr.message);
        }

        // Fetch any existing item swaps / replacements for this sale
        let swaps = [];
        try {
            const [swapRows] = await db.query(`
                SELECT sw.*, u.username as cashier
                FROM item_swaps sw
                LEFT JOIN users u ON sw.cashier_id = u.id
                WHERE sw.sale_id = ? OR sw.order_number = ?
                ORDER BY sw.id DESC
            `, [id, saleRows[0]?.order_number || '']);
            swaps = swapRows;
        } catch (swapErr) {
            console.warn('Failed to fetch item_swaps for sale:', swapErr.message);
        }

        const sale = saleRows[0];
        const numTotal = Number(sale.total_amount || 0);
        const computedVatable = Number(sale.subtotal_amount) || Math.round((numTotal / 1.12) * 100) / 100;
        const computedVat = Number(sale.tax_amount) || Math.round((numTotal - computedVatable) * 100) / 100;

        sale.vatable_amount = computedVatable;
        sale.vat_amount = computedVat;
        sale.tax_amount = computedVat;
        sale.vat_exempt_amount = 0.00;
        sale.zero_rated_amount = 0.00;

        res.json({ ...sale, items, returns, swaps });
    } catch (err) {
        next(err);
    }
};

// ==========================================
// GET BEST SELLERS AGGREGATION
// GET /api/sales/best-sellers?limit=5&days=30
// ==========================================
exports.getBestSellers = async (req, res) => {
    const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 5));
    const days = req.query.days ? parseInt(req.query.days, 10) : null;

    try {
        let whereClause = 'WHERE 1=1';
        const params = [];

        if (days && Number.isInteger(days) && days > 0) {
            whereClause += ' AND s.sale_date >= DATE_SUB(NOW(), INTERVAL ? DAY)';
            params.push(days);
        }

        params.push(limit);

        let [bestSellers] = await db.query(`
            SELECT 
                COALESCE(p.id, si.product_id) AS id,
                COALESCE(p.sku, si.part_number) AS sku,
                COALESCE(p.name, si.product_name) AS name,
                COALESCE(p.brand, si.brand) AS brand,
                COALESCE(p.category, 'General') AS category,
                CAST(COALESCE(p.selling_price, si.price) AS DOUBLE) AS retail_price,
                CAST(COALESCE(p.current_stock, p.stock, 0) AS SIGNED) AS current_stock,
                CAST(COALESCE(SUM(si.quantity), 0) AS SIGNED) AS units_sold,
                CAST(COUNT(DISTINCT s.id) AS SIGNED) AS order_count
            FROM sale_items si
            JOIN sales s ON si.sale_id = s.id
            LEFT JOIN products p ON si.product_id = p.id
            ${whereClause}
            GROUP BY 
                p.id, si.product_id, p.sku, si.part_number, p.name, si.product_name,
                p.brand, si.brand, p.category, p.selling_price, si.price, p.current_stock, p.stock
            ORDER BY units_sold DESC
            LIMIT ?
        `, params);

        // Ensure all slots up to limit are populated so Top 1 to Top 5 are always returned
        if (bestSellers.length < limit) {
            const existingIds = bestSellers.map(b => b.id).filter(Boolean);
            const remainingCount = limit - bestSellers.length;
            const notInClause = existingIds.length > 0 ? `AND p.id NOT IN (${existingIds.join(',')})` : '';

            const [fillRows] = await db.query(`
                SELECT 
                    p.id,
                    COALESCE(p.sku, p.part_number) AS sku,
                    p.name,
                    p.brand,
                    p.category,
                    CAST(p.selling_price AS DOUBLE) AS retail_price,
                    CAST(COALESCE(p.current_stock, p.stock, 0) AS SIGNED) AS current_stock,
                    0 AS units_sold,
                    0 AS order_count
                FROM products p
                WHERE p.is_active = 1 ${notInClause}
                ORDER BY COALESCE(p.current_stock, p.stock, 0) DESC, p.id ASC
                LIMIT ?
            `, [remainingCount]);

            bestSellers = [...bestSellers, ...fillRows];
        }

        return res.json({
            success: true,
            timeframe: days ? `Last ${days} days` : 'All time',
            count: bestSellers.length,
            data: bestSellers
        });
    } catch (err) {
        console.error('Best Sellers Query Error:', err);
        return res.status(500).json({ error: 'Failed to retrieve best-selling products.' });
    }
};

// ==========================================
// VOID SALE AND REOPEN ITEMS INTO CART
// POST /api/sales/:id/void-and-reopen
// ==========================================
exports.voidAndReopen = async (req, res, next) => {
    const saleId = Number(req.params.id);
    const userId = req.user?.id;
    const userRole = req.user?.role;
    const reason = req.body.reason ? String(req.body.reason).trim() : '';

    if (!saleId || !Number.isInteger(saleId) || saleId <= 0) {
        return res.status(400).json({ message: 'Valid sale ID is required' });
    }

    if (!reason) {
        return res.status(422).json({ message: 'A mandatory reason note is required to void this sale' });
    }

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();

        // 1. Fetch sale with pessimistic lock
        const [sales] = await connection.query(
            'SELECT * FROM sales WHERE id = ? FOR UPDATE',
            [saleId]
        );

        if (sales.length === 0) {
            await connection.rollback();
            return res.status(404).json({ message: 'Sale record not found' });
        }

        const sale = sales[0];

        // Authorization check: Cashier who created the sale or any Admin
        if (userRole !== 'admin' && sale.user_id !== userId) {
            await connection.rollback();
            return res.status(403).json({ 
                message: 'Unauthorized: Only the cashier who made this sale or an administrator can void and reopen it' 
            });
        }

        if (sale.status === 'VOIDED') {
            await connection.rollback();
            return res.status(422).json({ message: 'This transaction has already been voided' });
        }

        if (sale.status === 'REFUNDED') {
            await connection.rollback();
            return res.status(422).json({ message: 'This transaction has already been refunded and cannot be voided' });
        }

        // Strict Active Shift Lock: Voids are permitted ONLY on transactions belonging to the current active shift
        const [activeFloats] = await connection.query(
            `SELECT id, shift_code, current_cash_balance, assigned_at, status 
             FROM cash_floats 
             WHERE status = 'ACTIVE' 
             ORDER BY assigned_at DESC LIMIT 1 FOR UPDATE`
        );

        if (activeFloats.length === 0) {
            await connection.rollback();
            return res.status(400).json({ 
                message: 'No active cash shift is currently open. Voiding transactions is strictly restricted to the current active shift.' 
            });
        }

        const activeFloat = activeFloats[0];
        const saleTime = new Date(sale.sale_date).getTime();
        const shiftStartTime = new Date(activeFloat.assigned_at).getTime();

        if (saleTime < shiftStartTime - 60000) {
            await connection.rollback();
            return res.status(400).json({ 
                message: `This transaction belongs to a closed historical shift. Void is only permitted for transactions within the active shift (${activeFloat.shift_code || 'current'}). Please use Item Replace / Swap for historical order adjustments.` 
            });
        }

        // 2. Fetch all sale items with current product metadata
        const [saleItems] = await connection.query(
            `SELECT si.*, p.name as current_product_name, p.is_serialized, p.cost_price as current_cost_price, p.selling_price, p.retail_price
             FROM sale_items si
             JOIN products p ON si.product_id = p.id
             WHERE si.sale_id = ?`,
            [saleId]
        );

        // 3. Reverse inventory movements & release serials
        for (const item of saleItems) {
            // If item has serial numbers, restore their quantity and mark available
            const [serials] = await connection.query(
                'SELECT serial_id, quantity FROM sale_item_serials WHERE sale_item_id = ?',
                [item.id]
            );

            let primarySerialId = null;
            if (serials.length > 0) {
                primarySerialId = serials[0].serial_id;
                for (const s of serials) {
                    const restoredLotQty = Number(s.quantity || item.quantity || 1);
                    await connection.query(
                        "UPDATE product_serials SET quantity = quantity + ?, status = 'available' WHERE id = ?",
                        [restoredLotQty, s.serial_id]
                    );
                }
            }

            // Restore inventory using immutable 'RETURN' ledger movement
            await applyMovement(connection, {
                itemId: item.product_id,
                serialId: primarySerialId,
                transactionType: 'RETURN',
                quantityChange: item.quantity,
                referenceNo: sale.order_number || `SO-${sale.id}`,
                referenceType: 'SALE_VOID',
                referenceId: sale.id,
                unitCost: Number(item.cost_price || 0),
                remarks: `Sale Void & Reopen: ${sale.order_number || sale.id} (${item.quantity}x ${item.product_name})`,
                createdBy: userId
            });
        }

        // 4. Mark sale as VOIDED in database with mandatory reason note
        await connection.query(
            "UPDATE sales SET status = 'VOIDED', voided_at = NOW(), void_reason = ? WHERE id = ?",
            [reason, saleId]
        );

                // Deduct physical cash/gcash sales from active drawer if voided sale belongs to active shift
        const pmVoid = String(sale.payment_method || '').toLowerCase();
        const voidCash = Number(sale.cash_amount || (pmVoid === 'cash' ? sale.total_amount : 0));
        const voidGcash = Number(sale.gcash_amount || (pmVoid === 'gcash' ? sale.total_amount : 0));
        if (activeFloat) {
            const prevBal = Number(activeFloat.current_cash_balance || 0);
            const newBal = voidCash > 0 ? Math.max(0, Math.round((prevBal - voidCash) * 100) / 100) : prevBal;
            await connection.query(
                `UPDATE cash_floats SET 
                    current_cash_balance = ?,
                    expected_cash = ?,
                    cash_sales = GREATEST(0, COALESCE(cash_sales, 0) - ?),
                    gcash_sales = GREATEST(0, COALESCE(gcash_sales, 0) - ?),
                    sales_count = GREATEST(0, COALESCE(sales_count, 0) - 1)
                 WHERE id = ?`,
                [newBal, newBal, voidCash, voidGcash, activeFloat.id]
            );
            if (voidCash > 0) {
                await logCashMovement(connection, {
                    cashFloatId: activeFloat.id,
                    staffId: userId,
                    staffUsername: req.user?.username || 'Staff',
                    movementType: 'SALE_VOID',
                    amount: voidCash,
                    balanceBefore: prevBal,
                    balanceAfter: newBal,
                    referenceId: `VOID-${saleId}`,
                    notes: `Voided cash sale #${sale.order_number || saleId}: -₱${voidCash.toFixed(2)}`
                });
            }
        }

        await connection.commit();

        try {
            await auditService.log({
                userId,
                userName: req.user?.username || 'Staff',
                userRole: req.user?.role || 'admin',
                ipAddress: req.ip || req.connection?.remoteAddress,
                module: 'Sales & POS',
                actionType: 'Sale Voided',
                entityType: 'sale',
                entityId: String(saleId),
                referenceId: String(sale.order_number || saleId),
                oldValue: `Status: ${sale.status || 'SOLD'}, Total: ₱${Number(sale.total_amount || 0).toFixed(2)}`,
                newValue: 'Status: VOIDED (Reopened to Cart)',
                reason: reason || 'Sale Voided'
            });
        } catch (auditErr) {
            console.error('[Void Audit Log Warning]:', auditErr.message);
        }

        // 5. Structure items so the POS frontend can directly populate the cart
        const cartItems = saleItems.map(item => ({
            id: item.product_id,
            product_id: item.product_id,
            productId: item.product_id,
            name: item.product_name,
            product_name: item.product_name,
            part_number: item.part_number,
            brand: item.brand,
            size: item.size,
            price: Number(item.price || item.selling_price || item.retail_price || 0),
            quantity: Number(item.quantity),
            is_serialized: normalizeBoolean(item.is_serialized),
            serial_ids: []
        }));

        res.status(200).json({
            success: true,
            message: `Order ${sale.order_number || ('#' + sale.id)} voided successfully. Items returned to cart.`,
            orderNumber: sale.order_number || ('SO-' + sale.id),
            saleId: sale.id,
            items: cartItems
        });

    } catch (err) {
        await connection.rollback();
        next(err);
    } finally {
        connection.release();
    }
};

// ==========================================
// PROCESS SALE RETURN & REFUND
// POST /api/sales/:id/refund
// ==========================================
exports.processSaleRefund = async (req, res, next) => {
    const saleId = Number(req.params.id);
    const userId = req.user?.id;
    const userRole = req.user?.role;
    const { items, refundPaymentMethod, reason } = req.body;

    if (!saleId || !Number.isInteger(saleId) || saleId <= 0) {
        return res.status(400).json({ message: 'Valid sale ID is required' });
    }

    if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ message: 'At least one item must be selected for return/refund' });
    }

    const ALLOWED_DISPOSITIONS = ['RESTOCK', 'DAMAGE', 'RETURN_TO_SUPPLIER'];

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();

        // 1. Lock sale row
        const [sales] = await connection.query(
            'SELECT * FROM sales WHERE id = ? FOR UPDATE',
            [saleId]
        );

        if (sales.length === 0) {
            await connection.rollback();
            return res.status(404).json({ message: 'Sale record not found' });
        }

        const sale = sales[0];

        // Authorization check: Administrator only
        const roleLower = String(userRole || '').toLowerCase();
        if (roleLower !== 'admin') {
            await connection.rollback();
            return res.status(403).json({
                message: 'Unauthorized: Administrator authorization required to process a return/refund'
            });
        }

        if (sale.status === 'VOIDED') {
            await connection.rollback();
            return res.status(422).json({ message: 'Cannot process a return/refund on a VOIDED transaction' });
        }

        // 2. Lock sale items
        const [saleItems] = await connection.query(
            'SELECT * FROM sale_items WHERE sale_id = ? FOR UPDATE',
            [saleId]
        );
        const saleItemsMap = new Map(saleItems.map(si => [si.id, si]));

        let totalRefundAmount = 0;
        const validatedItems = [];

        for (const it of items) {
            const saleItemId = Number(it.sale_item_id || it.id);
            const originalItem = saleItemsMap.get(saleItemId);

            if (!originalItem) {
                await connection.rollback();
                return res.status(422).json({ message: `Item ID ${saleItemId} does not belong to sale #${saleId}` });
            }

            const returnQty = parseInt(it.quantity, 10);
            if (!Number.isInteger(returnQty) || returnQty <= 0) {
                await connection.rollback();
                return res.status(422).json({ message: `Invalid return quantity for item "${originalItem.product_name}"` });
            }

            const alreadyReturned = Number(originalItem.qty_returned || 0) + Number(originalItem.qty_swapped || 0);
            const maxReturnable = originalItem.quantity - alreadyReturned;

            if (returnQty > maxReturnable) {
                await connection.rollback();
                return res.status(422).json({
                    message: `Requested return quantity (${returnQty}) exceeds available returnable quantity (${maxReturnable}) for "${originalItem.product_name}"`
                });
            }

            const rawDisp = (it.disposition || 'RESTOCK').trim().toUpperCase();
            if (!ALLOWED_DISPOSITIONS.includes(rawDisp)) {
                await connection.rollback();
                return res.status(422).json({
                    message: `Invalid return disposition "${rawDisp}". Must be one of: ${ALLOWED_DISPOSITIONS.join(', ')}`
                });
            }

            const unitRefundPrice = it.refund_price !== undefined ? Number(it.refund_price) : Number(originalItem.price);
            const subtotalRefund = unitRefundPrice * returnQty;
            totalRefundAmount += subtotalRefund;

            validatedItems.push({
                saleItemId,
                productId: originalItem.product_id,
                productName: originalItem.product_name,
                partNumber: originalItem.part_number,
                brand: originalItem.brand,
                size: originalItem.size,
                quantity: returnQty,
                unitRefundPrice,
                subtotalRefund,
                costPrice: Number(originalItem.cost_price || 0),
                disposition: rawDisp,
                notes: it.notes || '',
                serialIds: Array.isArray(it.serial_ids) ? it.serial_ids : []
            });
        }

        // 3. Generate unique return reference number
        const [returnCountRows] = await connection.query(
            'SELECT COUNT(*) as count FROM sale_returns WHERE sale_id = ?',
            [saleId]
        );
        const retIndex = (returnCountRows[0]?.count || 0) + 1;
        const returnNumber = `RET-${sale.order_number || ('SO-' + sale.id)}-${String(retIndex).padStart(2, '0')}`;

        // 4. Insert into sale_returns
        const [retResult] = await connection.query(
            `INSERT INTO sale_returns (sale_id, return_number, user_id, total_refund_amount, refund_payment_method, reason, created_at)
             VALUES (?, ?, ?, ?, ?, ?, NOW())`,
            [
                saleId,
                returnNumber,
                userId,
                totalRefundAmount,
                refundPaymentMethod || sale.payment_method || 'Cash',
                reason || 'Customer Return/Refund'
            ]
        );
        const saleReturnId = retResult.insertId;

        // 5. Process each item: insert into sale_return_items, update sale_items, and execute inventory ledger movements
        for (const item of validatedItems) {
            await connection.query(
                `INSERT INTO sale_return_items (sale_return_id, sale_item_id, product_id, quantity, refund_price, refund_subtotal, disposition, notes)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    saleReturnId,
                    item.saleItemId,
                    item.productId,
                    item.quantity,
                    item.unitRefundPrice,
                    item.subtotalRefund,
                    item.disposition,
                    item.notes
                ]
            );

            // Update qty_returned on sale_items
            await connection.query(
                'UPDATE sale_items SET qty_returned = COALESCE(qty_returned, 0) + ? WHERE id = ?',
                [item.quantity, item.saleItemId]
            );

            // Inventory Movement execution based on disposition
            const itemRef = `${returnNumber}-${item.partNumber || item.productId}`;
            const itemRemarks = `Return/Refund (${item.disposition}) from Order ${sale.order_number || ('SO-' + sale.id)}: ${item.quantity}x ${item.productName}`;

            if (item.disposition === 'RESTOCK' || item.disposition === 'FOUND') {
                // If serials returned, restore their quantity and mark them back as available
                let primarySerialId = null;
                if (item.serialIds.length > 0) {
                    primarySerialId = item.serialIds[0];
                    for (const sId of item.serialIds) {
                        await connection.query(
                            "UPDATE product_serials SET quantity = quantity + ?, status = 'available' WHERE id = ?",
                            [item.quantity || 1, sId]
                        );
                    }
                }

                // RESTOCK: Restock to inventory (+ into inventory)
                await applyMovement(connection, {
                    itemId: item.productId,
                    serialId: primarySerialId,
                    transactionType: 'RETURN',
                    quantityChange: item.quantity,
                    referenceNo: itemRef,
                    referenceType: 'SALE_RETURN',
                    referenceId: saleReturnId,
                    unitCost: item.costPrice,
                    remarks: itemRemarks,
                    createdBy: userId
                });
            } else if (item.disposition === 'RETURN_TO_SUPPLIER') {
                // RETURN_TO_SUPPLIER: (- into inventory / return to supplier)
                // First return the unit into store custody from customer:
                await applyMovement(connection, {
                    itemId: item.productId,
                    transactionType: 'RETURN',
                    quantityChange: item.quantity,
                    referenceNo: `${itemRef}-IN`,
                    referenceType: 'SALE_RETURN',
                    referenceId: saleReturnId,
                    unitCost: item.costPrice,
                    remarks: `Customer return received: ${itemRemarks}`,
                    createdBy: userId
                });
                // Then dispatch out to supplier (- inventory):
                await applyMovement(connection, {
                    itemId: item.productId,
                    transactionType: 'RETURN_TO_SUPPLIER',
                    quantityChange: -item.quantity,
                    referenceNo: `${itemRef}-OUT`,
                    referenceType: 'SALE_RETURN',
                    referenceId: saleReturnId,
                    unitCost: item.costPrice,
                    remarks: `Supplier return dispatched: ${itemRemarks}`,
                    createdBy: userId
                });

                if (item.serialIds.length > 0) {
                    const placeholders = item.serialIds.map(() => '?').join(', ');
                    await connection.query(
                        `UPDATE product_serials SET status = 'returned_to_supplier' WHERE id IN (${placeholders})`,
                        item.serialIds
                    );
                }
            } else if (item.disposition === 'DAMAGE') {
                // DAMAGE: Damaged item, return to supplier / damage (- into inventory / damage)
                // First return the unit into store custody from customer:
                await applyMovement(connection, {
                    itemId: item.productId,
                    transactionType: 'RETURN',
                    quantityChange: item.quantity,
                    referenceNo: `${itemRef}-IN`,
                    referenceType: 'SALE_RETURN',
                    referenceId: saleReturnId,
                    unitCost: item.costPrice,
                    remarks: `Customer damaged return received: ${itemRemarks}`,
                    createdBy: userId
                });
                // Then write-off as damage (- inventory):
                await applyMovement(connection, {
                    itemId: item.productId,
                    transactionType: 'DAMAGE',
                    quantityChange: -item.quantity,
                    referenceNo: `${itemRef}-DMG`,
                    referenceType: 'SALE_RETURN',
                    referenceId: saleReturnId,
                    unitCost: item.costPrice,
                    remarks: `Damaged item write-off: ${itemRemarks}`,
                    createdBy: userId
                });

                if (item.serialIds.length > 0) {
                    const placeholders = item.serialIds.map(() => '?').join(', ');
                    await connection.query(
                        `UPDATE product_serials SET status = 'damaged' WHERE id IN (${placeholders})`,
                        item.serialIds
                    );
                }
            } else if (item.disposition === 'LOSS') {
                // LOSS: Unrecovered / Loss write-off (- negative into inventory)
                await applyMovement(connection, {
                    itemId: item.productId,
                    transactionType: 'LOSS',
                    quantityChange: -item.quantity,
                    referenceNo: `${itemRef}-LOSS`,
                    referenceType: 'SALE_RETURN',
                    referenceId: saleReturnId,
                    unitCost: item.costPrice,
                    remarks: `Loss write-off on refund: ${itemRemarks}`,
                    createdBy: userId
                });

                if (item.serialIds.length > 0) {
                    const placeholders = item.serialIds.map(() => '?').join(', ');
                    await connection.query(
                        `UPDATE product_serials SET status = 'lost' WHERE id IN (${placeholders})`,
                        item.serialIds
                    );
                }
            }

            // Record into return_refund_history audit table
            try {
                const [pRows] = await connection.query('SELECT stock, damaged_stock FROM products WHERE id = ?', [item.productId]);
                const pStock = Number(pRows[0]?.stock || 0);
                const pDamage = Number(pRows[0]?.damaged_stock || 0);

                let mType = 'CUSTOMER_RETURN_GOOD';
                let flowPath = 'Customer Return → Good';
                let targetBucket = 'INVENTORY';
                let effectBadge = `+${item.quantity} Inventory`;
                let status = 'COMPLETED';
                let invBefore = pStock;
                let invAfter = pStock;
                let dmgBefore = pDamage;
                let dmgAfter = pDamage;

                if (item.disposition === 'FOUND' || item.disposition === 'RESTOCK') {
                    mType = 'CUSTOMER_RETURN_GOOD';
                    flowPath = 'Customer Return → Good';
                    targetBucket = 'INVENTORY';
                    effectBadge = `+${item.quantity} Inventory`;
                    invBefore = Math.max(0, pStock - item.quantity);
                    invAfter = pStock;
                } else if (item.disposition === 'DAMAGE') {
                    mType = 'CUSTOMER_RETURN_DAMAGE';
                    flowPath = 'Customer Return → Damage';
                    targetBucket = 'DAMAGE';
                    effectBadge = `+${item.quantity} Damage`;
                    status = 'PENDING_SUPPLIER_RETURN';
                    dmgBefore = pDamage;
                    dmgAfter = pDamage + item.quantity;
                    // Increment damaged_stock in products table
                    await connection.query('UPDATE products SET damaged_stock = damaged_stock + ? WHERE id = ?', [item.quantity, item.productId]);
                } else if (item.disposition === 'LOSS') {
                    mType = 'LOSS_INVENTORY';
                    flowPath = 'Loss → Inventory';
                    targetBucket = 'INVENTORY';
                    effectBadge = `-${item.quantity} Inventory`;
                    invBefore = pStock + item.quantity;
                    invAfter = pStock;
                } else if (item.disposition === 'RETURN_TO_SUPPLIER') {
                    mType = 'INVENTORY_TO_SUPPLIER';
                    flowPath = 'Return to Supplier → Inventory';
                    targetBucket = 'INVENTORY';
                    effectBadge = `-${item.quantity} Inventory`;
                    invBefore = pStock + item.quantity;
                    invAfter = pStock;
                }

                await connection.query(`
                    INSERT INTO return_refund_history (
                        reference_no, order_id, sale_return_id, product_id, product_name, part_number,
                        movement_type, flow_path, qty, target_bucket, effect_badge,
                        inv_before, inv_after, damage_before, damage_after, refund_amount,
                        status, remarks, processed_by, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    returnNumber, saleId, saleReturnId, item.productId, item.productName, item.partNumber,
                    mType, flowPath, item.quantity, targetBucket, effectBadge,
                    invBefore, invAfter, dmgBefore, dmgAfter, item.subtotalRefund,
                    status, itemRemarks, req.user?.username || 'staff', new Date()
                ]);
            } catch (histErr) {
                console.error('Failed to log return_refund_history for refund item:', histErr);
            }

            // Record into customer_returns table for reporting and KPI metrics sync
            try {
                const retType = (item.unitRefundPrice === 0 || item.disposition === 'RESTOCK' || item.disposition === 'FOUND') ? 'OPTION_A_REPLACEMENT' : 'OPTION_B_REFUND';
                const condStatus = item.disposition === 'DAMAGE' ? 'DAMAGED' : 'GOOD';
                const shopLoss = item.disposition === 'DAMAGE' ? (item.costPrice * item.quantity) : 0;
                const refundMethod = (refundPaymentMethod === 'GCash') ? 'GCash' : ((item.unitRefundPrice === 0) ? 'None' : 'Cash');

                await connection.query(`
                    INSERT INTO customer_returns (
                        return_code, sale_id, sale_item_id, product_id, part_number,
                        product_name, brand, size, return_type, resolution_type,
                        condition_status, quantity, qty_returned, refund_amount,
                        sales_reversal_amount, shop_loss_amount, supplier_cost,
                        refund_method, reason, damage_reason, processed_by, return_date, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
                `, [
                    returnNumber,
                    saleId,
                    item.saleItemId,
                    item.productId,
                    item.partNumber || 'N/A',
                    item.productName || 'Unknown Product',
                    item.brand || 'Generic',
                    item.size || 'Unspecified',
                    retType,
                    item.disposition,
                    condStatus,
                    item.quantity,
                    item.quantity,
                    item.subtotalRefund,
                    item.subtotalRefund,
                    shopLoss,
                    item.costPrice,
                    refundMethod,
                    reason || 'Customer Return/Refund',
                    item.disposition === 'DAMAGE' ? (reason || 'Damaged unit') : null,
                    userId || 1
                ]);
            } catch (crErr) {
                console.error('Failed to log customer_returns row:', crErr);
            }
        }

        // 6. Check if all items in this sale are now completely returned
        const [updatedItems] = await connection.query(
            'SELECT SUM(quantity) as total_sold, SUM(COALESCE(qty_returned, 0) + COALESCE(qty_swapped, 0)) as total_returned FROM sale_items WHERE sale_id = ?',
            [saleId]
        );
        const totalSold = Number(updatedItems[0]?.total_sold || 0);
        const totalReturned = Number(updatedItems[0]?.total_returned || 0);

        const newStatus = (totalReturned >= totalSold && totalSold > 0) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

        await connection.query(
            `UPDATE sales 
             SET status = ?, 
                 refund_amount = COALESCE(refund_amount, 0) + ?, 
                 refunded_at = NOW() 
             WHERE id = ?`,
            [newStatus, totalRefundAmount, saleId]
        );

                // Deduct physical cash refund from active cash float if refund method is Cash
        const isCashRefund = String(refundPaymentMethod || sale.payment_method || 'Cash').trim().toLowerCase() === 'cash';
        if (isCashRefund && userId && totalRefundAmount > 0) {
            const [activeFloats] = await connection.query(
                `SELECT id, current_cash_balance FROM cash_floats 
                 WHERE staff_id = ? AND status = 'ACTIVE' 
                   AND DATE(CONVERT_TZ(assigned_at, '+00:00', '+08:00')) = DATE(CONVERT_TZ(NOW(), '+00:00', '+08:00'))
                 ORDER BY assigned_at DESC LIMIT 1 FOR UPDATE`,
                [userId]
            );
            if (activeFloats.length > 0) {
                const activeFloat = activeFloats[0];
                const prevBal = Number(activeFloat.current_cash_balance || 0);
                const newBal = Math.round((prevBal - totalRefundAmount) * 100) / 100;
                await connection.query(
                    `UPDATE cash_floats SET 
                        current_cash_balance = ?,
                        expected_cash = ?,
                        cash_refunds = cash_refunds + ?
                     WHERE id = ?`,
                    [newBal, newBal, totalRefundAmount, activeFloat.id]
                );
                await logCashMovement(connection, {
                    cashFloatId: activeFloat.id,
                    staffId: userId,
                    staffUsername: req.user?.username || 'Staff',
                    movementType: 'REFUND_PAYOUT',
                    amount: totalRefundAmount,
                    balanceBefore: prevBal,
                    balanceAfter: newBal,
                    referenceId: returnNumber,
                    notes: `Cash refund for ${returnNumber} (Order ${sale.order_number || ('SO-' + sale.id)}): -₱${totalRefundAmount.toFixed(2)}`
                });
            }
        }

        await connection.commit();

        try {
            await auditService.log({
                userId,
                userName: username || 'Staff',
                userRole: req.user?.role || 'admin',
                ipAddress: req.ip || req.connection?.remoteAddress,
                module: 'Inventory & Defects',
                actionType: 'Defective Returned to Supplier',
                entityType: 'product',
                entityId: String(product.id),
                referenceId: supplierRef,
                newValue: `Returned ${returnQty}x ${product.name} to ${supplierName || 'supplier'}`,
                reason: supplierRemarks
            });
        } catch (auditErr) {
            console.error('[Supplier Return Audit Log Warning]:', auditErr.message);
        }

        res.status(200).json({
            success: true,
            message: `Return & Refund (${returnNumber}) processed successfully.`,
            returnNumber,
            totalRefundAmount,
            status: newStatus,
            saleId
        });

    } catch (err) {
        await connection.rollback();
        next(err);
    } finally {
        connection.release();
    }
};

// ==========================================
// GET ALL RETURNS & REFUNDS HISTORY
// GET /api/sales/returns/history
// ==========================================
exports.getReturnsHistory = async (req, res, next) => {
    const userId = req.user?.id;
    const role = req.user?.role;

    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 20));
        const offset = (page - 1) * limit;

        const whereClauses = [];
        const whereParams = [];

        if (role !== 'admin' && req.query.selfOnly === 'true') {
            whereClauses.push('sr.user_id = ?');
            whereParams.push(userId);
        } else if (req.query.user && req.query.user !== 'ALL') {
            if (Number.isInteger(Number(req.query.user))) {
                whereClauses.push('sr.user_id = ?');
                whereParams.push(Number(req.query.user));
            } else {
                whereClauses.push('u.username = ?');
                whereParams.push(req.query.user);
            }
        } else if (req.query.cashier && req.query.cashier !== 'ALL') {
            whereClauses.push('u.username = ?');
            whereParams.push(req.query.cashier);
        }

        if (!req.query.startDate && !req.query.endDate && req.query.date) {
            if (req.query.date.toLowerCase() === 'today') {
                whereClauses.push("(DATE(CONVERT_TZ(sr.created_at, '+00:00', '+08:00')) = DATE(CONVERT_TZ(NOW(), '+00:00', '+08:00')) OR DATE(sr.created_at) = CURDATE())");
            } else {
                whereClauses.push("(DATE(CONVERT_TZ(sr.created_at, '+00:00', '+08:00')) = ? OR DATE(sr.created_at) = ?)");
                whereParams.push(req.query.date, req.query.date);
            }
        }

        if (req.query.startDate) {
            whereClauses.push("(DATE(CONVERT_TZ(sr.created_at, '+00:00', '+08:00')) >= ? OR DATE(sr.created_at) >= ?)");
            whereParams.push(req.query.startDate, req.query.startDate);
        }

        if (req.query.endDate) {
            whereClauses.push("(DATE(CONVERT_TZ(sr.created_at, '+00:00', '+08:00')) <= ? OR DATE(sr.created_at) <= ?)");
            whereParams.push(req.query.endDate, req.query.endDate);
        }

        if (req.query.search && req.query.search.trim()) {
            const pattern = `%${req.query.search.trim()}%`;
            whereClauses.push(`(
                sr.return_number LIKE ?
                OR s.order_number LIKE ?
                OR u.username LIKE ?
                OR sr.reason LIKE ?
                OR EXISTS (
                    SELECT 1 FROM sale_return_items sri
                    JOIN products p ON sri.product_id = p.id
                    WHERE sri.sale_return_id = sr.id
                    AND (p.name LIKE ? OR p.part_number LIKE ?)
                )
            )`);
            whereParams.push(pattern, pattern, pattern, pattern, pattern, pattern);
        }

        const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

        const countQuery = `
            SELECT COUNT(*) AS total 
            FROM sale_returns sr
            JOIN sales s ON sr.sale_id = s.id
            JOIN users u ON sr.user_id = u.id
            ${whereSQL}
        `;
        const [countRows] = await db.query(countQuery, whereParams);
        const total = countRows[0]?.total || 0;

        const dataQuery = `
            SELECT 
                sr.id,
                sr.sale_id,
                sr.return_number,
                sr.total_refund_amount,
                sr.refund_payment_method,
                sr.reason,
                sr.created_at,
                s.order_number,
                s.sale_date,
                u.username AS cashier,
                GROUP_CONCAT(DISTINCT CONCAT(sri.quantity, 'x ', p.name) SEPARATOR ', ') AS products_returned,
                GROUP_CONCAT(DISTINCT p.part_number SEPARATOR ', ') AS part_numbers,
                GROUP_CONCAT(DISTINCT sri.disposition SEPARATOR ', ') AS dispositions
            FROM sale_returns sr
            JOIN sales s ON sr.sale_id = s.id
            JOIN users u ON sr.user_id = u.id
            LEFT JOIN sale_return_items sri ON sri.sale_return_id = sr.id
            LEFT JOIN products p ON sri.product_id = p.id
            ${whereSQL}
            GROUP BY sr.id, sr.sale_id, sr.return_number, sr.total_refund_amount, sr.refund_payment_method, sr.reason, sr.created_at, s.order_number, s.sale_date, u.username
            ORDER BY sr.created_at DESC, sr.id DESC
            LIMIT ? OFFSET ?
        `;

        const [returns] = await db.query(dataQuery, [...whereParams, limit, offset]);

        res.json({
            success: true,
            data: returns,
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (err) {
        next(err);
    }
};



/**
 * GET /api/sales/returns/metrics
 * Returns the 4 top-level KPI metrics for Return & Refund:
 * - total_returns: Total count of customer returns processed
 * - total_sales_reversal: Total gross sales value refunded to customers (₱)
 * - total_shop_return_losses: Total net cost absorbed by shop on damaged returns (₱)
 * - total_swaps: Total Option A replacement swaps processed (count)
 */
exports.getReturnSummaryMetrics = async (req, res, next) => {
    try {
        let totalReturns = 0;
        let totalSalesReversal = 0;
        let totalShopLosses = 0;
        let totalSwaps = 0;

        // Query customer_returns table (the primary ground truth for returns & defect analytics)
        try {
            const [crRows] = await db.query(`
                SELECT 
                    COUNT(*) AS total_returns,
                    COALESCE(SUM(COALESCE(sales_reversal_amount, refund_amount, 0)), 0) AS total_sales_reversal,
                    COALESCE(SUM(COALESCE(shop_loss_amount, supplier_cost * quantity, 0)), 0) AS total_shop_return_losses,
                    COALESCE(SUM(CASE WHEN return_type = 'OPTION_A_REPLACEMENT' THEN quantity ELSE 0 END), 0) AS total_swaps
                FROM customer_returns
            `);
            if (crRows && crRows.length > 0) {
                totalReturns = Number(crRows[0].total_returns || 0);
                totalSalesReversal = Number(crRows[0].total_sales_reversal || 0);
                totalShopLosses = Number(crRows[0].total_shop_return_losses || 0);
                totalSwaps = Number(crRows[0].total_swaps || 0);
            }
        } catch (crErr) {
            console.warn('customer_returns metric query error:', crErr.message);
        }

        res.json({
            success: true,
            data: {
                total_returns: totalReturns,
                total_sales_reversal: totalSalesReversal,
                total_shop_return_losses: totalShopLosses,
                total_swaps: totalSwaps
            }
        });
    } catch (err) {
        console.error('getReturnSummaryMetrics error:', err);
        next(err);
    }
};

/**
 * GET /api/sales/returns/audit-history
 * Returns the complete Return / Refund & Stock Adjustment History Table
 * showing both Inventory Balance and Damage Balance side-by-side.
 */
exports.getReturnRefundAuditHistory = async (req, res, next) => {
    try {
        const { filter, search, date } = req.query;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 10));
        const offset = (page - 1) * limit;

        let whereClauses = [];
        let params = [];

        if (filter && filter !== 'ALL') {
            if (filter === 'CUSTOMER_RETURNS') {
                whereClauses.push("movement_type IN ('CUSTOMER_RETURN_GOOD', 'CUSTOMER_RETURN_DAMAGE')");
            } else if (filter === 'DAMAGE') {
                whereClauses.push("(movement_type IN ('CUSTOMER_RETURN_DAMAGE', 'SHELF_TO_DAMAGE', 'DAMAGE_TO_SUPPLIER') OR target_bucket = 'DAMAGE')");
            } else if (filter === 'LOSS') {
                whereClauses.push("movement_type = 'LOSS_INVENTORY'");
            } else if (filter === 'FOUND') {
                whereClauses.push("movement_type = 'FOUND_INVENTORY'");
            } else if (filter === 'RETURN_TO_SUPPLIER') {
                whereClauses.push("movement_type IN ('DAMAGE_TO_SUPPLIER', 'INVENTORY_TO_SUPPLIER')");
            }
        }

        if (search && search.trim()) {
            const s = `%${search.trim()}%`;
            whereClauses.push(`(
                reference_no LIKE ? 
                OR product_name LIKE ? 
                OR part_number LIKE ? 
                OR remarks LIKE ?
                OR processed_by LIKE ?
                OR supplier_name LIKE ?
                OR status LIKE ?
                OR flow_path LIKE ?
                OR movement_type LIKE ?
                OR CAST(order_id AS CHAR) LIKE ?
                OR CONCAT('SO-', order_id) LIKE ?
            )`);
            params.push(s, s, s, s, s, s, s, s, s, s, s);
        }

        if (date && date.trim()) {
            whereClauses.push("DATE(created_at) = ?");
            params.push(date.trim());
        }

                const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

        // Total count for pagination
        const [countRows] = await db.query(
            `SELECT COUNT(*) AS total FROM return_refund_history ${whereSQL}`,
            params
        );
        const total = countRows[0]?.total || 0;

        const [rows] = await db.query(`
            SELECT 
                id, reference_no, order_id, sale_return_id,
                product_id, product_name, part_number,
                movement_type, flow_path, qty, target_bucket, effect_badge,
                inv_before, inv_after, damage_before, damage_after,
                refund_amount, supplier_name, status, remarks,
                processed_by, created_at
            FROM return_refund_history
            ${whereSQL}
            ORDER BY created_at DESC, id DESC
            LIMIT ? OFFSET ?
        `, [...params, limit, offset]);

        res.json({
            success: true,
            data: rows,
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit) || 1
            }
        });
    } catch (err) {
        console.error('getReturnRefundAuditHistory error:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            try {
                const ensureSchema = require('../utils/ensureSchema');
                await ensureSchema();
            } catch (sErr) {}
            return res.json({ success: true, data: [] });
        }
        next(err);
    }
};

/**
 * POST /api/sales/returns/damage-to-supplier
 * Executes Damage -> Return to Supplier:
 * Deducts -1 Damage from damaged_stock while sellable inventory stays unchanged (inv_before == inv_after).
 * Marks the original pending damaged item as RETURNED_TO_SUPPLIER and logs an audit row.
 */
exports.returnDamageToSupplier = async (req, res, next) => {
    const { historyId, supplierName, remarks } = req.body;
    const userId = req.user?.id;
    const username = req.user?.username || 'admin';
    if (String(req.user?.role || '').toLowerCase() !== 'admin') {
        return res.status(403).json({ message: 'Unauthorized: Administrator authorization required' });
    }

    if (!historyId) {
        return res.status(400).json({ message: 'historyId is required' });
    }

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();

        // 1. Lock history row
        const [rows] = await connection.query(
            'SELECT * FROM return_refund_history WHERE id = ? FOR UPDATE',
            [historyId]
        );

        if (rows.length === 0) {
            await connection.rollback();
            return res.status(404).json({ message: 'Return/refund history record not found' });
        }

        const original = rows[0];
        if (original.status === 'RETURNED_TO_SUPPLIER') {
            await connection.rollback();
            return res.status(400).json({ message: 'This damaged unit has already been returned to the supplier' });
        }

        // 2. Lock product row
        const [prodRows] = await connection.query(
            'SELECT id, name, part_number, stock, damaged_stock, cost_price FROM products WHERE id = ? FOR UPDATE',
            [original.product_id]
        );

        if (prodRows.length === 0) {
            await connection.rollback();
            return res.status(404).json({ message: 'Product record not found' });
        }

        const product = prodRows[0];
        const returnQty = original.qty || 1;
        const currentDamage = Number(product.damaged_stock || 0);
        const newDamage = Math.max(0, currentDamage - returnQty);
        const currentStock = Number(product.stock || 0);

        // Deduct from damaged_stock only; sellable shelf inventory does not double-deduct!
        await connection.query(
            'UPDATE products SET damaged_stock = ? WHERE id = ?',
            [newDamage, product.id]
        );

        // Update original row status
        await connection.query(
            "UPDATE return_refund_history SET status = 'RETURNED_TO_SUPPLIER' WHERE id = ?",
            [historyId]
        );

        // Generate supplier dispatch reference (e.g. SUP-003 or SUP-YYYY)
        const supplierRef = `SUP-${String(Date.now()).slice(-4)}`;
        const supplierRemarks = remarks || `Handed defective unit back to ${supplierName || 'supplier'} delivery rider`;

        // Insert new audit row for Damage -> Return to Supplier
        await connection.query(`
            INSERT INTO return_refund_history (
                reference_no, order_id, sale_return_id, product_id, product_name, part_number,
                movement_type, flow_path, qty, target_bucket, effect_badge,
                inv_before, inv_after, damage_before, damage_after,
                supplier_name, status, remarks, processed_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            supplierRef, original.order_id, original.sale_return_id, product.id, product.name, product.part_number,
            'DAMAGE_TO_SUPPLIER', 'Damage → Return to Supplier', returnQty, 'DAMAGE', `-${returnQty} Damage`,
            currentStock, currentStock, currentDamage, newDamage,
            supplierName || 'Parts Supplier', 'RETURNED_TO_SUPPLIER', supplierRemarks, username, new Date()
        ]);

// Damage pool movements are tracked in return_refund_history

        await connection.commit();

        try {
            await auditService.log({
                userId,
                userName: username || 'Staff',
                userRole: req.user?.role || 'admin',
                ipAddress: req.ip || req.connection?.remoteAddress,
                module: 'Inventory & Defects',
                actionType: 'Defective Returned to Supplier',
                entityType: 'product',
                entityId: String(product.id),
                referenceId: supplierRef,
                newValue: `Returned ${returnQty}x ${product.name} to ${supplierName || 'supplier'}`,
                reason: supplierRemarks
            });
        } catch (auditErr) {
            console.error('[Supplier Return Audit Log Warning]:', auditErr.message);
        }

        res.json({
            success: true,
            message: `Successfully returned ${returnQty} defective unit(s) to supplier. -${returnQty} Damage applied. Sellable inventory preserved (${currentStock} → ${currentStock}).`,
            data: {
                reference_no: supplierRef,
                inv_before: currentStock,
                inv_after: currentStock,
                damage_before: currentDamage,
                damage_after: newDamage
            }
        });
    } catch (err) {
        await connection.rollback();
        next(err);
    } finally {
        connection.release();
    }
};
