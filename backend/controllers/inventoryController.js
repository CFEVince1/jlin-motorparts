const db = require('../config/db');
const { applyMovement } = require('../services/inventoryService');
const { AppValidationError, AppNotFoundError } = require('../utils/errors');

/**
 * GET /api/inventory
 */
exports.getInventory = async (req, res, next) => {
    try {
        const [products] = await db.query(`
            SELECT 
                p.id,
                p.id AS item_id,
                COALESCE(p.sku, p.part_number) AS sku,
                p.part_number,
                p.name AS product_name,
                p.name,
                p.brand,
                p.category,
                p.shelf_location,
                p.size,
                p.measurement,
                p.thread_type,
                p.is_serialized,
                COALESCE(p.stock, p.current_stock, 0) AS current_stock,
                p.stock,
                COALESCE(p.sellable_stock, p.stock, 0) AS sellable_stock,
                COALESCE(p.damaged_stock, 0) AS damaged_stock,
                p.supplier_id,
                COALESCE(s.name, p.supplier_name) AS default_supplier_name,
                COALESCE(s.fb_page_name, s.name, p.supplier_name) AS default_supplier_fb_page,
                s.messenger_url AS default_supplier_messenger_url,
                s.facebook_page_url AS default_supplier_facebook_url,
                p.reorder_level,
                p.cost_price,
                p.markup_percentage,
                COALESCE(p.retail_price, p.selling_price) AS retail_price,
                p.selling_price AS price,
                COALESCE(
                    GROUP_CONCAT(
                        DISTINCT TRIM(CONCAT(mm.model, ' ', COALESCE(mm.year_model, '')))
                        ORDER BY mm.model, mm.year_model
                        SEPARATOR ', '
                    ),
                    ''
                ) AS compatibility_display
            FROM products p
            LEFT JOIN suppliers s ON s.id = p.supplier_id
            LEFT JOIN product_compatibilities pc ON pc.product_id = p.id AND pc.compatibility_status = 'COMPATIBLE'
            LEFT JOIN motorcycle_models mm ON mm.id = pc.motorcycle_model_id
            WHERE p.is_active = true
            GROUP BY 
                p.id,
                p.part_number,
                p.sku,
                p.name,
                p.brand,
                p.category,
                p.size,
                p.measurement,
                p.thread_type,
                p.is_serialized,
                p.shelf_location,
                p.stock,
                p.current_stock,
                p.sellable_stock,
                p.damaged_stock,
                p.supplier_id,
                s.name,
                p.supplier_name,
                s.fb_page_name,
                s.messenger_url,
                s.facebook_page_url,
                p.reorder_level,
                p.cost_price,
                p.markup_percentage,
                p.selling_price,
                p.retail_price
            ORDER BY p.name ASC
        `);

        let allSerials = [];
        try {
            const productIds = products.map(p => p.id);
            if (productIds.length > 0) {
                const [serialsRows] = await db.query(`
                    SELECT id, product_id, serial_number, quantity, status
                    FROM product_serials
                    WHERE product_id IN (?)
                    ORDER BY id ASC
                `, [productIds]);
                allSerials = serialsRows;
            }
        } catch (serialErr) {
            allSerials = [];
        }

        const result = products.map(p => {
            const prodSerials = allSerials.filter(s => s.product_id === p.id);
            const availableSerials = prodSerials.filter(s => (s.status === 'available' || s.status === null) && s.quantity > 0);
            const serialNumbers = availableSerials.map(s => s.serial_number);
            const isSerialized = Boolean(p.is_serialized);
            const effectiveStock = isSerialized 
                ? availableSerials.reduce((sum, s) => sum + Number(s.quantity || 0), 0)
                : Number(p.stock ?? p.current_stock ?? 0);

            return {
                ...p,
                shelf_location: p.shelf_location || '',
                stock: effectiveStock,
                current_stock: effectiveStock,
                sellable_stock: effectiveStock,
                damaged_stock: Number(p.damaged_stock || 0),
                default_facebook_supplier: p.default_supplier_fb_page || p.default_supplier_name || 'Direct Wholesale',
                supplier_name: p.default_supplier_name || p.supplier_name || 'FB Supplier',
                is_serialized: isSerialized,
                serials: prodSerials,
                available_serials: availableSerials,
                serial_numbers: serialNumbers,
                serial_display: isSerialized
                    ? (serialNumbers.length > 0 ? serialNumbers.join(', ') : 'No serials')
                    : '-'
            };
        });

        res.json(result);
    } catch (err) {
        next(err);
    }
};

/**
 * POST /api/inventory/receive
 * - Verify supplier
 * - Check (supplier_id, reference_no) uniqueness
 * - Create receiving_records
 * - Sort items by itemId to prevent deadlocks
 * - Insert receiving_record_items and call applyMovement (STOCK_IN) atomically
 */
exports.receiveStock = async (req, res, next) => {
    const { 
        supplier_id, 
        supplierId, 
        reference_no, 
        referenceNo, 
        reference_number, 
        deliveryPersonnel, 
        driver_name,
        driverName: driverNameField,
        courier_service,
        courierService,
        mechanic_name,
        mechanicName,
        receiver_name,
        receiverName,
        inspected_by,
        payment_source,
        paymentSource,
        notes, 
        items 
    } = req.body;
    let finalSupplierId = Number(supplier_id || supplierId);
    let refNo = (reference_no || referenceNo || reference_number || '').trim();
    const userId = req.user?.id || null;

    if (!finalSupplierId) {
        const [dSupp] = await db.query('SELECT id FROM suppliers WHERE is_active = 1 ORDER BY id ASC LIMIT 1');
        finalSupplierId = dSupp.length > 0 ? dSupp[0].id : 1;
    }

    if (!refNo) {
        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const rand = Math.floor(100 + Math.random() * 900);
        refNo = `RCV-${dateStr}-${rand}`;
    }

    const driverName = (deliveryPersonnel || driver_name || driverNameField || 'Direct Restock').trim();
    if (driverName && driverName !== 'Direct Restock') {
        if (!/^[a-zA-Z\s.'\-()]+$/.test(driverName) || driverName.replace(/[^a-zA-Z]/g, '').length < 2) {
            return res.status(422).json({
                message: 'Delivery personnel / driver name must contain valid letters and spaces',
                errors: [{ field: 'deliveryPersonnel', message: 'Driver name must contain only letters, spaces, and ()' }]
            });
        }
    }

    const cleanMechanic = (mechanic_name || mechanicName || inspected_by || 'Shop Inspector').trim();
    const cleanCourier = (courier_service || courierService || 'Direct Intake').trim();
    const cleanReceiver = (receiver_name || receiverName || req.user?.username || 'Admin').trim();

    if (!items || !Array.isArray(items) || items.length === 0) {
        return res.status(422).json({ 
            message: 'Receiving record must contain at least one item',
            errors: [{ field: 'items', message: 'Items array cannot be empty' }]
        });
    }

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();

        // 1. Verify supplier exists and is active (resilient column query)
        let suppliers = [];
        try {
            const [sRows] = await connection.query(
                'SELECT id, name, is_active FROM suppliers WHERE id = ?',
                [finalSupplierId]
            );
            suppliers = sRows;
        } catch (sErr) {
            const [sFallback] = await connection.query(
                'SELECT id, name FROM suppliers WHERE id = ?',
                [finalSupplierId]
            );
            suppliers = sFallback.map(s => ({ ...s, is_active: 1 }));
        }

        if (suppliers.length === 0) {
            await connection.rollback();
            return res.status(422).json({ message: `Supplier with ID ${finalSupplierId} not found` });
        }
        if (suppliers[0].is_active !== undefined && !suppliers[0].is_active) {
            await connection.rollback();
            return res.status(422).json({ message: `Supplier "${suppliers[0].name}" is currently inactive` });
        }

        // 2. Check (supplier_id, reference_no) uniqueness
        let existingRef = [];
        try {
            const [eRef] = await connection.query(
                'SELECT id FROM receiving_records WHERE supplier_id = ? AND (reference_no = ? OR reference_number = ?)',
                [finalSupplierId, refNo, refNo]
            );
            existingRef = eRef;
        } catch (refCheckErr) {
            try {
                const [eRef2] = await connection.query(
                    'SELECT id FROM receiving_records WHERE supplier_id = ? AND reference_number = ?',
                    [finalSupplierId, refNo]
                );
                existingRef = eRef2;
            } catch (_) {
                existingRef = [];
            }
        }

        if (existingRef.length > 0) {
            await connection.rollback();
            return res.status(422).json({ 
                message: `Duplicate receiving reference "${refNo}" for supplier "${suppliers[0].name}"`,
                errors: [{ field: 'reference_no', message: 'Reference number already exists for this supplier' }]
            });
        }

        // 3. Sort items by itemId to prevent lock order deadlocks
        const sortedItems = [...items].sort((a, b) => {
            const idA = Number(a.itemId || a.item_id || a.product_id);
            const idB = Number(b.itemId || b.item_id || b.product_id);
            return idA - idB;
        });

        // 4. Calculate total cost, fetch product definitions, and validate line items
        const productIds = [...new Set(sortedItems.map(it => Number(it.itemId || it.item_id || it.product_id)))];
        let productRows = [];
        try {
            const [pRows] = await connection.query(
                `SELECT id, name, part_number, is_serialized, cost_price, selling_price, retail_price, markup_percentage FROM products WHERE id IN (?)`,
                [productIds]
            );
            productRows = pRows;
        } catch (fetchErr) {
            const [pFallback] = await connection.query(
                `SELECT id, name, part_number, is_serialized, cost_price, selling_price FROM products WHERE id IN (?)`,
                [productIds]
            );
            productRows = pFallback;
        }
        const productMap = new Map(productRows.map(p => [p.id, p]));

        let totalCost = 0;
        let totalDeliveredQty = 0;
        let totalAcceptedQty = 0;
        let totalRejectedQty = 0;
        let totalRejectedAmount = 0;

        const validatedItems = [];
        const seenBatchSerialIds = new Set();
        const seenBatchNewSerials = new Set();
        const seenBatchNonSerialized = new Set();

        for (const item of sortedItems) {
            const resolvedId = Number(item.itemId || item.item_id || item.product_id);
            const rawDelivered = item.delivered_quantity ?? item.deliveredQuantity;
            const rawRejected = item.rejected_quantity ?? item.rejectedQuantity;
            const rawAccepted = item.quantity ?? item.accepted_quantity ?? item.acceptedQuantity;

            const rejectedQty = Math.max(0, parseInt(rawRejected || 0, 10));
            const acceptedQty = Math.max(0, parseInt(rawAccepted !== undefined ? rawAccepted : (rawDelivered !== undefined ? rawDelivered - rejectedQty : 0), 10));
            const deliveredQty = rawDelivered !== undefined 
                ? Math.max(0, parseInt(rawDelivered, 10)) 
                : (acceptedQty + rejectedQty);

            const costPrice = Number(item.cost_price ?? item.costPrice ?? 0);
            const prod = productMap.get(resolvedId);

            if (!resolvedId || !prod) {
                throw new AppValidationError(`Invalid item or product not found: ID ${resolvedId}`);
            }
            if (!Number.isInteger(deliveredQty) || deliveredQty <= 0) {
                throw new AppValidationError(`Invalid delivered quantity for "${prod.name}". Delivered count must be greater than 0.`);
            }
            if (acceptedQty + rejectedQty !== deliveredQty) {
                throw new AppValidationError(`Quantity mismatch for "${prod.name}": Accepted (${acceptedQty}) + Rejected (${rejectedQty}) must equal Delivered (${deliveredQty}).`);
            }
            if (acceptedQty <= 0 && rejectedQty <= 0) {
                continue;
            }
            if (isNaN(costPrice) || costPrice < 0) {
                throw new AppValidationError(`Invalid unit cost for "${prod.name}". Cost cannot be negative.`);
            }

            const rejectionReason = rejectedQty > 0 
                ? String(item.rejection_reason || item.rejectionReason || 'Damaged / defective on arrival - returned to driver immediately before departure').trim()
                : null;

            const isSerialized = Boolean(prod.is_serialized);
            let targetSerialId = item.serial_id || item.serialId || null;
            let targetSerialNum = item.serial_number || item.serialNumber || null;
            let serialsList = [];
            if (Array.isArray(item.serials) && item.serials.length > 0) {
                serialsList = item.serials.map(s => String(s || '').trim().toUpperCase()).filter(Boolean);
            } else if (Array.isArray(item.serial_numbers) && item.serial_numbers.length > 0) {
                serialsList = item.serial_numbers.map(s => String(s || '').trim().toUpperCase()).filter(Boolean);
            } else if (typeof targetSerialNum === 'string' && targetSerialNum.trim()) {
                serialsList = [targetSerialNum.trim().toUpperCase()];
            }

            let lotIncrement = false;

            if (isSerialized && acceptedQty > 0) {
                if (targetSerialId) {
                    if (seenBatchSerialIds.has(Number(targetSerialId))) {
                        throw new AppValidationError(`Duplicate serial lot ID ${targetSerialId} within delivery batch. Consolidate quantities.`);
                    }
                    seenBatchSerialIds.add(Number(targetSerialId));

                    const [existingRows] = await connection.query(
                        'SELECT id, serial_number, quantity, status FROM product_serials WHERE id = ? AND product_id = ?',
                        [targetSerialId, resolvedId]
                    );
                    if (existingRows.length === 0) {
                        throw new AppValidationError(`Serial ID ${targetSerialId} not found for product "${prod.name}"`);
                    }
                    targetSerialNum = existingRows[0].serial_number;
                    lotIncrement = true;
                } else if (serialsList.length > 0) {
                    if (serialsList.length !== acceptedQty) {
                        throw new AppValidationError(`Product "${prod.name}" has ${acceptedQty} accepted units, but ${serialsList.length} serial numbers provided. Each accepted unit requires a serial number.`);
                    }
                    if (new Set(serialsList).size !== serialsList.length) {
                        const dupesInRow = serialsList.filter((s, idx) => serialsList.indexOf(s) !== idx);
                        throw new AppValidationError(`Duplicate serial number(s) within line item for "${prod.name}": ${dupesInRow.join(', ')}`);
                    }
                    for (const s of serialsList) {
                        if (seenBatchNewSerials.has(s)) {
                            throw new AppValidationError(`Duplicate serial number "${s}" detected across delivery batch.`);
                        }
                        seenBatchNewSerials.add(s);
                    }
                    const [existingSerials] = await connection.query(
                        'SELECT serial_number FROM product_serials WHERE UPPER(serial_number) IN (?)',
                        [serialsList]
                    );
                    if (existingSerials.length > 0) {
                        const dupList = existingSerials.map(r => r.serial_number).join(', ');
                        throw new AppValidationError(`Serial number(s) already exist in database: ${dupList}`);
                    }
                    lotIncrement = false;
                } else {
                    throw new AppValidationError(`Product "${prod.name}" is a serialized item. Serial numbers are required for all ${acceptedQty} accepted units.`);
                }
            } else if (!isSerialized) {
                if (seenBatchNonSerialized.has(resolvedId)) {
                    throw new AppValidationError(`Product duplicate detected for "${prod.name}" (ID ${resolvedId}). Consolidate quantities into a single row.`);
                }
                seenBatchNonSerialized.add(resolvedId);
            }

            totalCost += costPrice * acceptedQty;
            totalDeliveredQty += deliveredQty;
            totalAcceptedQty += acceptedQty;
            totalRejectedQty += rejectedQty;
            totalRejectedAmount += costPrice * rejectedQty;

            validatedItems.push({
                resolvedId,
                qty: acceptedQty,
                acceptedQty,
                deliveredQty,
                rejectedQty,
                rejectionReason,
                costPrice,
                prod,
                isSerialized,
                targetSerialId,
                targetSerialNum,
                serialsList,
                lotIncrement,
                newSellingPrice: item.new_selling_price ?? item.newSellingPrice
            });
        }

        if (totalAcceptedQty <= 0 || validatedItems.every(it => it.acceptedQty <= 0)) {
            throw new AppValidationError('At least one line item must have an accepted good quantity greater than 0.');
        }

        // 5. Payment Source: 100% Paid by Owner Funds (Zero connection to Cashier's Shift Cash Drawer)
        const finalPaymentSource = 'owner_funds';
        const assignedCashFloatId = null;

        // 6. Create receiving_records header
        const combinedInspectedBy = cleanMechanic 
            ? `Mechanic: ${cleanMechanic} | Receiver: ${cleanReceiver}` 
            : (inspected_by || `Receiver: ${cleanReceiver}`);

        let finalNotes = notes ? notes.trim() : '';
        if (driverName) {
            const driverPart = `Driver: ${driverName} (${cleanCourier})`;
            finalNotes = finalNotes ? `${driverPart} | ${finalNotes}` : driverPart;
        }
        const payPart = `Paid in Cash by Owner (₱${totalCost.toFixed(2)} • ₱0.00 Shift Drawer Impact)`;
        finalNotes = finalNotes ? `${payPart} | ${finalNotes}` : payPart;
        if (totalRejectedQty > 0) {
            finalNotes += ` [INSPECTION: ${totalRejectedQty} damaged units REJECTED & returned immediately to driver before departure. Deducted ₱${totalRejectedAmount.toFixed(2)}]`;
        }
        finalNotes = finalNotes.trim() || null;

        let receivingRecordId;
        try {
            const [recResult] = await connection.query(
                `INSERT INTO receiving_records (
                    supplier_id, reference_number, reference_no, received_by, inspected_by,
                    delivery_personnel, courier_service, mechanic_name, receiver_name,
                    total_delivered_qty, total_accepted_qty, total_rejected_qty, total_rejected_amount,
                    total_cost, payment_source, cash_float_id, status, notes, received_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, NOW())`,
                [
                    finalSupplierId, refNo, refNo, userId, combinedInspectedBy,
                    driverName || null, cleanCourier || null, cleanMechanic || null, cleanReceiver || null,
                    totalDeliveredQty, totalAcceptedQty, totalRejectedQty, totalRejectedAmount,
                    totalCost, finalPaymentSource, assignedCashFloatId, finalNotes
                ]
            );
            receivingRecordId = recResult.insertId;
        } catch (recErr) {
            console.warn('[Receiving Header Fallback]:', recErr.message);
            const [fallbackRec] = await connection.query(
                `INSERT INTO receiving_records (
                    supplier_id, reference_number, reference_no, received_by,
                    total_cost, status, notes, received_at
                ) VALUES (?, ?, ?, ?, ?, 'received', ?, NOW())`,
                [finalSupplierId, refNo, refNo, userId, totalCost, finalNotes]
            );
            receivingRecordId = fallbackRec.insertId;
        }

        // 6. Insert receiving_record_items and call applyMovement (STOCK_IN) atomically for accepted items
        const processedItems = [];
        for (const item of validatedItems) {
            const { 
                resolvedId, 
                acceptedQty, 
                deliveredQty, 
                rejectedQty, 
                rejectionReason, 
                costPrice, 
                isSerialized, 
                targetSerialId, 
                targetSerialNum, 
                serialsList,
                lotIncrement 
            } = item;

            const subtotal = costPrice * acceptedQty;
            const serialsStr = isSerialized 
                ? (serialsList && serialsList.length > 0 ? serialsList.join(', ') : (targetSerialNum || null)) 
                : null;

            try {
                await connection.query(
                    `INSERT INTO receiving_record_items (
                        receiving_record_id, product_id, item_id, quantity, delivered_quantity, 
                        rejected_quantity, rejection_reason, cost_price, subtotal, serials
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        receivingRecordId, resolvedId, resolvedId, acceptedQty, 
                        deliveredQty, rejectedQty, rejectionReason, costPrice, subtotal, serialsStr
                    ]
                );
            } catch (rriErr) {
                console.warn('[Receiving Line Items Fallback]:', rriErr.message);
                await connection.query(
                    `INSERT INTO receiving_record_items (
                        receiving_record_id, product_id, quantity, cost_price, subtotal
                    ) VALUES (?, ?, ?, ?, ?)`,
                    [receivingRecordId, resolvedId, acceptedQty, costPrice, subtotal]
                );
            }

            // If item has accepted quantity, update inventory stock
            let effectiveSerialId = targetSerialId || null;
            let movement = null;

            if (acceptedQty > 0) {
                if (isSerialized) {
                    if (lotIncrement && targetSerialId) {
                        await connection.query(
                            "UPDATE product_serials SET quantity = quantity + ?, status = 'available' WHERE id = ?",
                            [acceptedQty, targetSerialId]
                        );
                        effectiveSerialId = targetSerialId;
                    } else if (serialsList && serialsList.length > 0) {
                        for (const s of serialsList) {
                            try {
                                const [sRes] = await connection.query(
                                    "INSERT INTO product_serials (product_id, serial_number, quantity, status, created_at) VALUES (?, ?, 1, 'available', NOW())",
                                    [resolvedId, s]
                                );
                                if (!effectiveSerialId) effectiveSerialId = sRes.insertId;
                            } catch (psErr) {
                                const [sResFallback] = await connection.query(
                                    "INSERT INTO product_serials (product_id, serial_number, quantity, status) VALUES (?, ?, 1, 'available')",
                                    [resolvedId, s]
                                );
                                if (!effectiveSerialId) effectiveSerialId = sResFallback.insertId;
                            }
                        }
                    } else if (targetSerialNum) {
                        try {
                            const [insertRes] = await connection.query(
                                "INSERT INTO product_serials (product_id, serial_number, quantity, status, created_at) VALUES (?, ?, ?, 'available', NOW())",
                                [resolvedId, targetSerialNum, acceptedQty]
                            );
                            effectiveSerialId = insertRes.insertId;
                        } catch (psErr) {
                            const [insertResFallback] = await connection.query(
                                "INSERT INTO product_serials (product_id, serial_number, quantity, status) VALUES (?, ?, ?, 'available')",
                                [resolvedId, targetSerialNum, acceptedQty]
                            );
                            effectiveSerialId = insertResFallback.insertId;
                        }
                    }
                }

                movement = await applyMovement(connection, {
                    itemId: resolvedId,
                    serialId: effectiveSerialId,
                    transactionType: 'STOCK_IN',
                    quantityChange: acceptedQty,
                    referenceNo: refNo,
                    referenceType: 'RECEIVING_RECORD',
                    referenceId: receivingRecordId,
                    unitCost: costPrice,
                    remarks: finalNotes || `Stock receiving ref: ${refNo}`,
                    createdBy: userId
                });

                // Auto-Repricing & Rounding Rule:
                // 1. Only trigger automatic price hike when newCost > oldCost (or explicit new retail price provided).
                // 2. If newCost <= oldCost (supplier discount), keep current retail price locked to retain profit margin.
                // 3. Clean Peso Rounding: CEIL to nearest ₱5.00 (e.g. ₱337.50 -> ₱340.00).
                const oldCost = Number(prod.cost_price || 0);
                const oldPrice = Number(prod.selling_price || prod.retail_price || 0);
                const markup = Number(prod.markup_percentage || 0);
                const rawNewSelling = item.newSellingPrice;
                let finalNewPrice = rawNewSelling !== undefined && rawNewSelling !== null && !isNaN(Number(rawNewSelling)) && Number(rawNewSelling) > 0
                    ? Number(rawNewSelling)
                    : (costPrice > oldCost && markup > 0 ? Math.ceil(costPrice * (1 + markup / 100) / 5) * 5 : oldPrice);

                const shouldAutoReprice = (costPrice > oldCost && finalNewPrice > 0) || 
                    (rawNewSelling !== undefined && rawNewSelling !== null && Number(rawNewSelling) > 0 && Number(rawNewSelling) !== oldPrice);

                if (shouldAutoReprice) {
                    try {
                        await connection.query(
                            `UPDATE products 
                             SET cost_price = ?, supplier_cost = ?, selling_price = ?, retail_price = ?, updated_at = NOW() 
                             WHERE id = ?`,
                            [costPrice, costPrice, finalNewPrice, finalNewPrice, resolvedId]
                        );
                    } catch (pUpdateErr) {
                        try {
                            await connection.query(
                                `UPDATE products 
                                 SET cost_price = ?, selling_price = ?, updated_at = NOW() 
                                 WHERE id = ?`,
                                [costPrice, finalNewPrice, resolvedId]
                            );
                        } catch (_) {
                            await connection.query(
                                `UPDATE products 
                                 SET cost_price = ? 
                                 WHERE id = ?`,
                                [costPrice, resolvedId]
                            );
                        }
                    }

                    // Write Price_Auto_Updated into audit_logs (resilient fallback)
                    try {
                        await connection.query(
                            `INSERT INTO audit_logs (
                                user_id, user_name, user_role, module, action_type, entity_type, entity_id, reference_id,
                                old_value, new_value, reason, metadata, created_at
                            ) VALUES (?, ?, ?, 'PURCHASING', 'Price_Auto_Updated', 'product', ?, ?, ?, ?, ?, ?, NOW())`,
                            [
                                userId,
                                cleanReceiver || req.user?.username || 'Owner',
                                req.user?.role || 'admin',
                                resolvedId,
                                refNo,
                                JSON.stringify({ cost_price: oldCost, retail_price: oldPrice }),
                                JSON.stringify({ cost_price: costPrice, retail_price: finalNewPrice }),
                                `Auto-repriced from supplier stock-in DR #${refNo}: Cost ₱${oldCost.toFixed(2)} → ₱${costPrice.toFixed(2)}, Retail ₱${oldPrice.toFixed(2)} → ₱${finalNewPrice.toFixed(2)} (${markup}% markup, rounded ₱5)`,
                                JSON.stringify({
                                    supplier_id: finalSupplierId,
                                    reference_no: refNo,
                                    old_cost: oldCost,
                                    new_cost: costPrice,
                                    old_price: oldPrice,
                                    new_price: finalNewPrice,
                                    markup_percentage: markup,
                                    rounding_rule: 'CEIL_5'
                                })
                            ]
                        );
                    } catch (auditErr) {
                        try {
                            await connection.query(
                                `INSERT INTO audit_logs (user_id, username, action_type, module, details, created_at)
                                 VALUES (?, ?, 'Price_Auto_Updated', 'PURCHASING', ?, NOW())`,
                                [
                                    userId,
                                    cleanReceiver || req.user?.username || 'Owner',
                                    `Auto-repriced: Cost ₱${oldCost.toFixed(2)} → ₱${costPrice.toFixed(2)}, Retail ₱${oldPrice.toFixed(2)} → ₱${finalNewPrice.toFixed(2)}`
                                ]
                            );
                        } catch (_) {
                            // Non-blocking audit notice
                        }
                    }
                }
            }

            // Rejected quantity is deducted on the spot and stored in receiving_records / receiving_record_items

            processedItems.push({
                product_id: resolvedId,
                delivered_quantity: deliveredQty,
                accepted_quantity: acceptedQty,
                rejected_quantity: rejectedQty,
                rejection_reason: rejectionReason,
                cost_price: costPrice,
                subtotal,
                movement,
                serials: serialsStr
            });
        }

        // Auto-clear restock requests & flags on truck delivery in Stock-In (Receiving)
        try {
            const receivedProductIds = validatedItems.map(i => i.resolvedId).filter(Boolean);
            if (receivedProductIds.length > 0) {
                // 1. Auto-Clear on Truck Delivery / Partial Delivery Protection:
                // Clears restock_requested_at, restock_requested_by, and restock_note so:
                // - If new_sellable_stock > reorder_level: Item is healthy and completely cleared.
                // - If new_sellable_stock <= reorder_level (Partial delivery): Item remains in Low Stock,
                //   and becomes eligible for a fresh restock request on the Staff dashboard!
                await connection.query(`
                    UPDATE products
                    SET restock_requested_at = NULL,
                        restock_requested_by = NULL,
                        restock_note = NULL
                    WHERE id IN (?)
                `, [receivedProductIds]);

                // 2. Resolve PENDING entries in restock_requests table
                await connection.query(`
                    UPDATE restock_requests rr
                    SET rr.status = 'RESOLVED',
                        rr.resolved_at = NOW(),
                        rr.admin_notes = COALESCE(CONCAT(COALESCE(rr.admin_notes, ''), ' [Auto-resolved by Stock-In ref: ${refNo}]'), 'Auto-resolved by Stock-In')
                    WHERE rr.product_id IN (?)
                      AND rr.status = 'PENDING'
                `, [receivedProductIds]);
            }
        } catch (autoResolveErr) {
            console.error('Failed to auto-resolve restock requests on stock-in:', autoResolveErr);
        }

        await connection.commit();

        res.status(201).json({
            message: totalRejectedQty > 0 
                ? `Stock received successfully! ${totalAcceptedQty} good units added to inventory. ${totalRejectedQty} damaged units rejected & returned to driver.`
                : 'Stock received and inventory ledger updated successfully',
            receiving_record: {
                id: receivingRecordId,
                supplier_id: finalSupplierId,
                supplier_name: suppliers[0].name,
                fb_page_name: suppliers[0].fb_page_name,
                messenger_url: suppliers[0].messenger_url,
                reference_no: refNo,
                driver_name: driverName,
                courier_service: cleanCourier,
                mechanic_name: cleanMechanic,
                receiver_name: cleanReceiver,
                total_delivered_qty: totalDeliveredQty,
                total_accepted_qty: totalAcceptedQty,
                total_rejected_qty: totalRejectedQty,
                total_rejected_amount: totalRejectedAmount,
                total_cost: totalCost,
                payment_source: finalPaymentSource,
                cash_float_id: assignedCashFloatId,
                status: 'received',
                items: processedItems
            }
        });

    } catch (err) {
        await connection.rollback();
        console.error('[receiveStock Error]:', err);
        return res.status(err.status || 500).json({
            success: false,
            message: err.message || 'Failed to submit receiving record',
            error: err.message
        });
    } finally {
        connection.release();
    }
};

/**
 * POST /api/inventory/adjustments
 * - Handles DAMAGE, LOSS, RETURN_TO_SUPPLIER, and FOUND
 * - Requires reference number and remarks for all adjustments
 * - Locks the item row before validating FOUND restorations against previous LOSS records
 */
exports.recordAdjustment = async (req, res, next) => {
    const {
        item_id,
        itemId,
        productId,
        transaction_type,
        transactionType,
        movement_type,
        movementType,
        quantity,
        reference_no,
        referenceNo,
        remarks,
        notes,
        loss_transaction_id,
        lossTransactionId,
        loss_reference_no,
        loss_reference,
        lossReferenceNo
    } = req.body;

    const resolvedId = Number(item_id || itemId || productId);
    const resolvedType = (movement_type || movementType || transaction_type || transactionType || '').trim().toUpperCase();
    const resolvedRef = (reference_no || referenceNo || '').trim() || `ADJ-${Date.now().toString().slice(-6)}`;
    const resolvedRemarks = (remarks || notes || '').trim();
    let resolvedLossTxId = loss_transaction_id || lossTransactionId || null;
    const resolvedLossRef = (loss_reference_no || loss_reference || lossReferenceNo || '').trim();
    const qty = Number(quantity);
    const userId = req.user?.id || null;
    const userRole = (req.user?.role || '').toLowerCase();

    // Enforce administrator / staff / cashier role check for stock & damage adjustments
    if (!['admin', 'staff', 'cashier'].includes(userRole)) {
        return res.status(403).json({
            message: 'Forbidden: Stock adjustments require staff, cashier, or administrator authorization'
        });
    }

    if (!resolvedRemarks) {
        return res.status(422).json({
            message: 'Remarks are required for all adjustments',
            errors: [{ field: 'remarks', message: 'Remarks required' }]
        });
    }

    const ALLOWED_TYPES = ['DAMAGE', 'LOSS', 'FOUND', 'RETURN_TO_SUPPLIER', 'ADJUSTMENT_ADD', 'ADJUSTMENT_SUB', 'PHYSICAL_AUDIT'];
    if (!ALLOWED_TYPES.includes(resolvedType)) {
        return res.status(422).json({
            message: `Invalid adjustment type "${resolvedType}". Must be one of: ${ALLOWED_TYPES.join(', ')}`,
            errors: [{ field: 'transaction_type', message: 'Invalid adjustment type' }]
        });
    }

    if (!resolvedId || !Number.isInteger(qty) || qty <= 0) {
        return res.status(422).json({
            message: 'A valid item ID and positive quantity are required',
            errors: [{ field: 'quantity', message: 'Quantity must be a positive integer' }]
        });
    }

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();

        // 1. Lock item row FIRST
        const [itemRows] = await connection.query(
            'SELECT id, name, sku, part_number, stock, current_stock, cost_price, is_serialized FROM products WHERE id = ? FOR UPDATE',
            [resolvedId]
        );
        if (itemRows.length === 0) {
            await connection.rollback();
            return res.status(404).json({ message: `Item ID ${resolvedId} not found` });
        }
        const item = itemRows[0];

        let quantityChange;

        // Check if serialized and handle specific serial lot
        const rawSerialId = req.body.serial_id || req.body.serialId || null;
        const newSerialNum = (req.body.new_serial_number || req.body.serial_number || '').trim();
        let targetSerialRow = null;

        if (item.is_serialized) {
            if (rawSerialId && rawSerialId !== '__NEW_SERIAL__') {
                const [sRows] = await connection.query(
                    'SELECT id, serial_number, quantity, status FROM product_serials WHERE id = ? AND product_id = ? FOR UPDATE',
                    [rawSerialId, resolvedId]
                );
                if (sRows.length > 0) {
                    targetSerialRow = sRows[0];
                }
            } else if (newSerialNum) {
                const [sRows] = await connection.query(
                    'SELECT id, serial_number, quantity, status FROM product_serials WHERE serial_number = ? AND product_id = ? FOR UPDATE',
                    [newSerialNum, resolvedId]
                );
                if (sRows.length > 0) {
                    targetSerialRow = sRows[0];
                } else if (resolvedType === 'FOUND' || resolvedType === 'ADJUSTMENT_ADD') {
                    const [insertRes] = await connection.query(
                        "INSERT INTO product_serials (product_id, serial_number, quantity, status, created_at) VALUES (?, ?, 0, 'available', NOW())",
                        [resolvedId, newSerialNum]
                    );
                    targetSerialRow = { id: insertRes.insertId, serial_number: newSerialNum, quantity: 0, status: 'available' };
                }
            }

            if (!targetSerialRow) {
                await connection.rollback();
                return res.status(422).json({
                    message: `Product "${item.name}" is a serialized item. Serial lot selection (serial_id or serial_number) is required for stock adjustments.`,
                    errors: [{ field: 'serial_id', message: 'Target serial lot required' }]
                });
            }

            if (resolvedType !== 'FOUND' && resolvedType !== 'ADJUSTMENT_ADD') {
                const availLotQty = Number(targetSerialRow.quantity || 0);
                if (availLotQty < qty) {
                    await connection.rollback();
                    return res.status(422).json({
                        message: `Insufficient stock in serial lot ${targetSerialRow.serial_number} (available: ${availLotQty}, requested: ${qty})`,
                        errors: [{ field: 'quantity', message: 'Requested quantity exceeds serial lot balance' }]
                    });
                }
            }
        }

        // 2. Determine quantity change direction
        if (resolvedType === 'FOUND' || resolvedType === 'ADJUSTMENT_ADD') {
            // Surplus / Found increases stock
            quantityChange = qty;
        } else {
            // Outflows: DAMAGE, LOSS, RETURN_TO_SUPPLIER, ADJUSTMENT_SUB decrease stock
            quantityChange = -qty;
        }

        // Update serial lot quantity if specified
        if (targetSerialRow) {
            if (resolvedType === 'FOUND' || resolvedType === 'ADJUSTMENT_ADD') {
                await connection.query(
                    "UPDATE product_serials SET quantity = quantity + ?, status = 'available' WHERE id = ?",
                    [qty, targetSerialRow.id]
                );
            } else {
                const newLotQty = Math.max(0, Number(targetSerialRow.quantity || 0) - qty);
                const newLotStatus = newLotQty === 0
                    ? (resolvedType === 'DAMAGE' ? 'damaged' : (resolvedType === 'LOSS' ? 'lost' : 'returned_to_supplier'))
                    : 'available';
                await connection.query(
                    'UPDATE product_serials SET quantity = ?, status = ? WHERE id = ?',
                    [newLotQty, newLotStatus, targetSerialRow.id]
                );
            }
        }

        // 3. Apply movement via inventoryService
        const movement = await applyMovement(connection, {
            itemId: resolvedId,
            serialId: targetSerialRow ? targetSerialRow.id : null,
            transactionType: resolvedType,
            quantityChange,
            referenceNo: resolvedRef,
            remarks: resolvedRemarks,
            lossTransactionId: resolvedType === 'FOUND' ? resolvedLossTxId : null,
            createdBy: userId
        });

        // 4. Log into return_refund_history audit trail
        try {
            const [pRows] = await connection.query('SELECT stock, damaged_stock, name, part_number FROM products WHERE id = ?', [resolvedId]);
            const p = pRows[0] || {};
            const pStock = Number(p.stock || 0);
            const pDamage = Number(p.damaged_stock || 0);

            let mType = 'LOSS_INVENTORY';
            let flowPath = 'Loss → Inventory';
            let targetBucket = 'INVENTORY';
            let effectBadge = `-${qty} Inventory`;
            let status = 'COMPLETED';
            let invBefore = movement.balance_before ?? (pStock + qty);
            let invAfter = movement.balance_after ?? pStock;
            let dmgBefore = pDamage;
            let dmgAfter = pDamage;

            if (resolvedType === 'DAMAGE') {
                mType = 'SHELF_TO_DAMAGE';
                flowPath = 'Customer Return → Damage';
                targetBucket = 'DAMAGE';
                effectBadge = `+${qty} Damage`;
                status = 'PENDING_SUPPLIER_RETURN';
                dmgBefore = pDamage;
                dmgAfter = pDamage + qty;
                await connection.query('UPDATE products SET damaged_stock = damaged_stock + ? WHERE id = ?', [qty, resolvedId]);
            } else if (resolvedType === 'FOUND') {
                mType = 'FOUND_INVENTORY';
                flowPath = 'Found → Inventory';
                targetBucket = 'INVENTORY';
                effectBadge = `+${qty} Inventory`;
                invBefore = movement.balance_before ?? (pStock - qty);
                invAfter = movement.balance_after ?? pStock;
            } else if (resolvedType === 'RETURN_TO_SUPPLIER') {
                mType = 'INVENTORY_TO_SUPPLIER';
                flowPath = 'Return to Supplier → Inventory';
                targetBucket = 'INVENTORY';
                effectBadge = `-${qty} Inventory`;
                invBefore = movement.balance_before ?? (pStock + qty);
                invAfter = movement.balance_after ?? pStock;
            }

            await connection.query(`
                INSERT INTO return_refund_history (
                    reference_no, product_id, product_name, part_number,
                    movement_type, flow_path, qty, target_bucket, effect_badge,
                    inv_before, inv_after, damage_before, damage_after,
                    status, remarks, processed_by, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                resolvedRef || `ADJ-${movement.id || Date.now()}`,
                resolvedId,
                p.name || 'Product',
                p.part_number || '',
                mType,
                flowPath,
                qty,
                targetBucket,
                effectBadge,
                invBefore,
                invAfter,
                dmgBefore,
                dmgAfter,
                status,
                resolvedRemarks || 'Audited direct adjustment',
                req.user?.username || 'admin',
                new Date()
            ]);
        } catch (auditErr) {
            console.error('Failed to log return_refund_history for adjustment:', auditErr);
        }

        // 5. Write to tamper-proof audit_logs ledger
        try {
            const auditService = require('../services/auditService');
            await auditService.log({
                req,
                module: 'Stock Adjustments',
                actionType: 'Stock Adjusted',
                entityType: 'product',
                entityId: resolvedId,
                referenceId: resolvedRef || `ADJ-${movement.id || Date.now()}`,
                oldValue: `Stock: ${invBefore} units`,
                newValue: `Stock: ${invAfter} units (${quantityChange >= 0 ? '+' : ''}${quantityChange})`,
                reason: resolvedRemarks || `Manual stock adjustment (${resolvedType})`,
                metadata: { adjustment_type: resolvedType, part_number: p.part_number, product_name: p.name }
            });
        } catch (alErr) {
            console.warn('Failed to write audit_log for stock adjustment:', alErr.message);
        }

        await connection.commit();

        res.status(200).json({
            message: `Inventory adjustment (${resolvedType}) successfully recorded`,
            adjustment: movement,
            transaction: movement
        });

    } catch (err) {
        await connection.rollback();
        console.error('[receiveStock Error]:', err);
        return res.status(err.status || 500).json({
            success: false,
            message: err.message || 'Failed to submit receiving record',
            error: err.message
        });
    } finally {
        connection.release();
    }
};

/**
 * GET /api/items/:id/open-losses (and /api/inventory/items/:id/open-losses)
 * Deprecated / removed in real-world store operations. Always returns empty array.
 */
exports.getOpenLosses = async (req, res, next) => {
    return res.json([]);
};

/**
 * GET /api/items/:id/ledger (and /api/inventory/items/:id/ledger)
 * Return paginated ledger records for an item, sorted strictly by it.id ASC
 */
exports.getItemLedger = async (req, res, next) => {
    try {
        const itemId = Number(req.params.id);
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
        const offset = (page - 1) * limit;

        if (!itemId) {
            return res.status(400).json({ message: 'Invalid item ID' });
        }

        const [countResult] = await db.query(
            'SELECT COUNT(*) as total FROM inventory_transactions WHERE product_id = ?',
            [itemId]
        );
        const total = countResult[0].total;

        const [records] = await db.query(
            `SELECT 
                it.id,
                it.transaction_number,
                it.reference_no,
                it.product_id,
                it.product_id AS item_id,
                it.transaction_type,
                it.quantity,
                it.quantity_change,
                it.balance_before,
                it.balance_after,
                it.unit_cost,
                it.reference_type,
                it.reference_id,
                it.loss_transaction_id,
                it.notes,
                it.remarks,
                it.created_by,
                it.created_at,
                u.username AS created_by_username
             FROM inventory_transactions it
             LEFT JOIN users u ON u.id = it.created_by
             WHERE it.product_id = ?
             ORDER BY it.id ASC
             LIMIT ? OFFSET ?`,
            [itemId, limit, offset]
        );

        res.json({
            data: records,
            transactions: records,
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
 * GET /api/inventory/movements
 * Return paginated stock movements and audit records across all inventory products.
 */
exports.getAllMovements = async (req, res, next) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 20));
        const offset = (page - 1) * limit;

        const whereClauses = [];
        const whereParams = [];

        if (req.query.productId || req.query.product_id) {
            whereClauses.push('it.product_id = ?');
            whereParams.push(Number(req.query.productId || req.query.product_id));
        }

        if (req.query.type && req.query.type !== 'ALL') {
            const t = req.query.type.toUpperCase().trim();
            if (t === 'STOCK_IN' || t === 'IN' || t === 'RECEIVE') {
                whereClauses.push("it.transaction_type IN ('STOCK_IN', 'IN', 'RECEIVE')");
            } else if (t === 'SALE' || t === 'OUT') {
                whereClauses.push("it.transaction_type IN ('SALE', 'OUT')");
            } else if (t === 'ADJUSTMENT' || t === 'ADJUST') {
                whereClauses.push("it.transaction_type IN ('ADJUSTMENT', 'ADJUST')");
            } else if (t === 'RETURN' || t === 'REFUND') {
                whereClauses.push("it.transaction_type IN ('RETURN', 'REFUND')");
            } else if (t === 'VOID') {
                whereClauses.push("it.transaction_type = 'VOID'");
            } else if (t === 'DAMAGE') {
                whereClauses.push("it.transaction_type = 'DAMAGE'");
            } else if (t === 'LOSS') {
                whereClauses.push("it.transaction_type = 'LOSS'");
            } else if (t === 'FOUND') {
                whereClauses.push("it.transaction_type IN ('FOUND', 'SURPLUS', 'ADJUSTMENT_ADD')");
            } else {
                whereClauses.push('it.transaction_type = ?');
                whereParams.push(t);
            }
        }

        if (req.query.startDate) {
            whereClauses.push('DATE(it.created_at) >= ?');
            whereParams.push(req.query.startDate);
        }

        if (req.query.endDate) {
            whereClauses.push('DATE(it.created_at) <= ?');
            whereParams.push(req.query.endDate);
        }

        if (req.query.search && req.query.search.trim()) {
            const rawSearch = req.query.search.trim();
            const pattern = `%${rawSearch}%`;
            
            // Check for shorthand reference aliases (OPN-1103, SO-0111, RET-0094)
            const opnMatch = rawSearch.match(/^OPN-(\d{2})(\d{2})(?:-(\d+))?/i);
            const soMatch = rawSearch.match(/^SO-0*(\d+)/i);
            const retMatch = rawSearch.match(/^RET-0*(\d+)/i);

            let aliasClause = '';
            const aliasParams = [];
            if (opnMatch) {
                aliasClause += ' OR it.reference_no LIKE ?';
                aliasParams.push(`%OPENING-%${opnMatch[1]}${opnMatch[2]}%`);
                if (opnMatch[3]) {
                    aliasClause += ' OR it.id LIKE ?';
                    aliasParams.push(`%${opnMatch[3]}`);
                }
            } else if (soMatch) {
                aliasClause += ' OR it.reference_no LIKE ?';
                aliasParams.push(`%SO-%${soMatch[1]}%`);
            } else if (retMatch) {
                aliasClause += ' OR it.reference_no LIKE ?';
                aliasParams.push(`%RET-%${retMatch[1]}%`);
            }

            whereClauses.push(`(
                it.reference_no LIKE ?
                OR it.transaction_number LIKE ?
                OR p.name LIKE ?
                OR p.part_number LIKE ?
                OR p.brand LIKE ?
                OR ps.serial_number LIKE ?
                OR it.remarks LIKE ?
                OR it.notes LIKE ?
                OR u.username LIKE ?
                ${aliasClause}
            )`);
            whereParams.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, ...aliasParams);
        }

        // Filter out zero-quantity baseline opening balance rows (e.g. Change 0, Balance 0->0)
        whereClauses.push("NOT (it.transaction_type = 'OPENING_BALANCE' AND COALESCE(it.quantity_change, it.quantity, 0) = 0 AND COALESCE(it.balance_after, 0) = 0)");

        const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

        const [countResult] = await db.query(
            `SELECT COUNT(*) as total FROM inventory_transactions it
             LEFT JOIN products p ON p.id = it.product_id
             LEFT JOIN product_serials ps ON ps.id = it.serial_id
             LEFT JOIN users u ON u.id = it.created_by
             ${whereSQL}`,
            whereParams
        );
        const total = countResult[0]?.total || 0;

        const [records] = await db.query(
            `SELECT 
                it.id,
                it.transaction_number,
                it.reference_no,
                it.product_id,
                it.product_id AS item_id,
                it.serial_id,
                ps.serial_number,
                p.is_serialized,
                p.name AS product_name,
                p.part_number,
                p.brand,
                p.category,
                p.shelf_location,
                it.transaction_type,
                it.quantity,
                it.quantity_change,
                it.balance_before,
                it.balance_after,
                it.unit_cost,
                it.reference_type,
                it.reference_id,
                it.notes,
                it.remarks,
                it.created_by,
                it.created_at,
                u.username AS created_by_username
             FROM inventory_transactions it
             LEFT JOIN products p ON p.id = it.product_id
             LEFT JOIN product_serials ps ON ps.id = it.serial_id
             LEFT JOIN users u ON u.id = it.created_by
             ${whereSQL}
             ORDER BY it.id DESC
             LIMIT ? OFFSET ?`,
            [...whereParams, limit, offset]
        );

        res.json({
            data: records,
            movements: records,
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
 * GET /api/inventory/receiving-history (and /api/inventory/receiving-records)
 * Returns history of stock deliveries received from suppliers, including line items.
 */
exports.getReceivingHistory = async (req, res, next) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 20));
        const offset = (page - 1) * limit;

        const whereClauses = [];
        const whereParams = [];

        if (req.query.supplierId || req.query.supplier_id) {
            whereClauses.push('rr.supplier_id = ?');
            whereParams.push(Number(req.query.supplierId || req.query.supplier_id));
        }

        if (req.query.startDate) {
            whereClauses.push('DATE(rr.received_at) >= ?');
            whereParams.push(req.query.startDate);
        }

        if (req.query.endDate) {
            whereClauses.push('DATE(rr.received_at) <= ?');
            whereParams.push(req.query.endDate);
        }

        // Strictly exclude test batches and test dummy products from receiving history
        whereClauses.push("NOT EXISTS (SELECT 1 FROM receiving_record_items rri_test JOIN products p_test ON p_test.id = rri_test.product_id WHERE rri_test.receiving_record_id = rr.id AND (LOWER(p_test.name) LIKE '%test%' OR LOWER(p_test.part_number) LIKE '%test%' OR LOWER(p_test.name) LIKE '%pretest%'))");
        whereClauses.push("LOWER(COALESCE(rr.reference_no, rr.reference_number, '')) NOT LIKE '%test%'");
        whereClauses.push("LOWER(COALESCE(rr.notes, '')) NOT LIKE '%test%'");

        if (req.query.search && req.query.search.trim()) {
            const rawSearch = req.query.search.trim();
            const pattern = `%${rawSearch}%`;
            whereClauses.push(`(
                rr.reference_number LIKE ? 
                OR rr.reference_no LIKE ? 
                OR s.name LIKE ? 
                OR rr.notes LIKE ?
                OR EXISTS (
                    SELECT 1 FROM receiving_record_items rri_s
                    JOIN products p_s ON p_s.id = rri_s.product_id
                    WHERE rri_s.receiving_record_id = rr.id
                    AND (p_s.name LIKE ? OR p_s.part_number LIKE ? OR p_s.brand LIKE ?)
                )
            )`);
            whereParams.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
        }

        const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

        // Total count of receiving records
        const [countRows] = await db.query(
            `SELECT COUNT(*) AS total FROM receiving_records rr JOIN suppliers s ON s.id = rr.supplier_id ${whereSQL}`,
            whereParams
        );
        const total = countRows[0]?.total || 0;

        // Overall summary totals
        const [summaryRows] = await db.query(`
            SELECT 
                COUNT(DISTINCT rr.id) AS total_batches,
                COALESCE(SUM(rri.quantity), 0) AS total_units_received,
                COALESCE(SUM(rri.rejected_quantity), 0) AS total_units_rejected,
                COALESCE(SUM(rri.subtotal), 0) AS total_received_value,
                COALESCE(SUM(COALESCE(rri.rejected_quantity, 0) * rri.cost_price), 0) AS total_rejected_value
            FROM receiving_records rr
            JOIN suppliers s ON s.id = rr.supplier_id
            LEFT JOIN receiving_record_items rri ON rri.receiving_record_id = rr.id
            ${whereSQL}
        `, whereParams);

        // Fetch paginated receiving batches
        const [records] = await db.query(`
            SELECT 
                rr.id,
                COALESCE(rr.reference_no, rr.reference_number) AS reference_no,
                rr.reference_number,
                rr.supplier_id,
                s.name AS supplier_name,
                s.fb_page_name,
                s.seller_contact_name,
                s.phone AS supplier_phone,
                s.messenger_url,
                rr.received_by,
                u.username AS received_by_username,
                rr.inspected_by,
                rr.delivery_personnel,
                rr.courier_service,
                rr.mechanic_name,
                rr.receiver_name,
                rr.total_delivered_qty,
                rr.total_accepted_qty,
                rr.total_rejected_qty,
                rr.total_rejected_amount,
                rr.total_cost,
                rr.payment_source,
                rr.cash_float_id,
                rr.status,
                rr.notes,
                rr.received_at,
                rr.created_at,
                COUNT(rri.id) AS items_count,
                COALESCE(SUM(rri.quantity), 0) AS total_quantity
            FROM receiving_records rr
            JOIN suppliers s ON s.id = rr.supplier_id
            LEFT JOIN users u ON u.id = rr.received_by
            LEFT JOIN receiving_record_items rri ON rri.receiving_record_id = rr.id
            ${whereSQL}
            GROUP BY rr.id
            ORDER BY rr.received_at DESC, rr.id DESC
            LIMIT ? OFFSET ?
        `, [...whereParams, limit, offset]);

        if (records.length > 0) {
            const recordIds = records.map(r => r.id);
            const [items] = await db.query(`
                SELECT 
                    rri.id,
                    rri.receiving_record_id,
                    rri.product_id,
                    p.part_number,
                    p.name AS product_name,
                    p.brand,
                    p.size,
                    p.is_serialized,
                    rri.quantity,
                    COALESCE(rri.delivered_quantity, rri.quantity) AS delivered_quantity,
                    COALESCE(rri.rejected_quantity, 0) AS rejected_quantity,
                    rri.rejection_reason,
                    rri.cost_price,
                    rri.subtotal,
                    rri.serials
                FROM receiving_record_items rri
                JOIN products p ON p.id = rri.product_id
                WHERE rri.receiving_record_id IN (?)
                ORDER BY rri.id ASC
            `, [recordIds]);

            const itemsByRecordId = {};
            for (const item of items) {
                if (!itemsByRecordId[item.receiving_record_id]) {
                    itemsByRecordId[item.receiving_record_id] = [];
                }
                itemsByRecordId[item.receiving_record_id].push(item);
            }

            for (const rec of records) {
                const allItems = itemsByRecordId[rec.id] || [];
                const acceptedItems = allItems.filter(it => Number(it.quantity || 0) > 0);
                rec.items = acceptedItems;
                rec.rejected_items = allItems.filter(it => Number(it.rejected_quantity || 0) > 0);
                rec.items_summary = acceptedItems.map(it => `${it.product_name} (x${it.quantity})`).join(', ');
            }
        }

        res.json({
            data: records,
            records,
            summary: summaryRows[0] || { total_batches: 0, total_units_received: 0, total_received_value: 0 },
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
 * GET /api/inventory/categories
 * Returns all categories with product counts and total units on shelf.
 */
exports.getCategories = async (req, res, next) => {
    try {
        const [categories] = await db.query(`
            SELECT 
                c.category_id,
                c.category_name,
                c.category_code,
                c.scope,
                COUNT(p.id) AS product_count,
                COALESCE(SUM(COALESCE(p.stock, p.current_stock, 0)), 0) AS total_units
            FROM categories c
            LEFT JOIN products p ON (
                p.category_id = c.category_id 
                OR p.category = c.category_name 
                OR p.category = c.category_code
            ) AND p.is_active = 1
            GROUP BY c.category_id, c.category_name, c.category_code, c.scope
            ORDER BY c.category_id ASC
        `);
        res.json(categories);
    } catch (err) {
        next(err);
    }
};

/**
 * POST /api/inventory/categories
 * Creates a new category.
 */
exports.createCategory = async (req, res, next) => {
    try {
        const name = (req.body.name || req.body.category_name || '').trim();
        if (!name) {
            return res.status(422).json({ message: 'Category name is required' });
        }
        const [existing] = await db.query('SELECT category_id FROM categories WHERE LOWER(category_name) = LOWER(?)', [name]);
        if (existing.length > 0) {
            return res.status(409).json({ message: `Category "${name}" already exists` });
        }
        const [result] = await db.query('INSERT INTO categories (category_name, created_at) VALUES (?, NOW())', [name]);
        res.status(201).json({ message: 'Category created successfully', category_id: result.insertId, category_name: name });
    } catch (err) {
        next(err);
    }
};

/**
 * PUT /api/inventory/categories/:id
 * Renames a category and cascades to products.
 */
exports.updateCategory = async (req, res, next) => {
    try {
        const id = Number(req.params.id);
        const newName = (req.body.name || req.body.category_name || '').trim();
        if (!id || !newName) {
            return res.status(422).json({ message: 'Valid category ID and new name are required' });
        }
        const [catRows] = await db.query('SELECT category_name FROM categories WHERE category_id = ?', [id]);
        if (catRows.length === 0) {
            return res.status(404).json({ message: 'Category not found' });
        }
        const oldName = catRows[0].category_name;
        await db.query('UPDATE categories SET category_name = ? WHERE category_id = ?', [newName, id]);
        await db.query('UPDATE products SET category = ? WHERE category = ? OR category_id = ?', [newName, oldName, id]);
        res.json({ message: `Category renamed to "${newName}" successfully`, old_name: oldName, new_name: newName });
    } catch (err) {
        next(err);
    }
};

/**
 * DELETE /api/inventory/categories/:id
 * Deletes category if no products are assigned.
 */
exports.deleteCategory = async (req, res, next) => {
    try {
        const id = Number(req.params.id);
        const [catRows] = await db.query('SELECT category_name, category_code FROM categories WHERE category_id = ?', [id]);
        if (catRows.length === 0) {
            return res.status(404).json({ message: 'Category not found' });
        }
        const { category_name: catName, category_code: catCode } = catRows[0];
        const [prods] = await db.query(
            'SELECT COUNT(*) AS cnt, COALESCE(SUM(stock), 0) AS units FROM products WHERE (category = ? OR category_id = ? OR category = ?) AND is_active = 1',
            [catName, id, catCode || '']
        );

        const reassignTarget = (req.body?.reassignTo || req.query?.reassignTo || req.body?.reassign_category_name || '').trim();

        if (prods[0].cnt > 0) {
            if (!reassignTarget) {
                return res.status(400).json({ 
                    message: `Category "${catName}" has ${prods[0].cnt} parts linked (${prods[0].units} units). Please specify a category to reassign them to.`,
                    linkedCount: prods[0].cnt
                });
            }

            // Reassign linked products to target category
            await db.query(
                'UPDATE products SET category = ? WHERE (category = ? OR category_id = ? OR category = ?) AND is_active = 1',
                [reassignTarget, catName, id, catCode || '']
            );
        }

        await db.query('DELETE FROM categories WHERE category_id = ?', [id]);
        res.json({ 
            message: prods[0].cnt > 0 
                ? `Category "${catName}" removed. ${prods[0].cnt} parts reassigned to "${reassignTarget}".`
                : `Category "${catName}" removed successfully` 
        });
    } catch (err) {
        next(err);
    }
};

/**
 * GET /api/inventory/brands
 * Returns all active brands with product count and stock.
 */
exports.getBrands = async (req, res, next) => {
    try {
        const [brands] = await db.query(`
            SELECT 
                b.brand_id,
                b.brand_name,
                b.country_origin,
                b.specialty,
                COUNT(p.id) AS product_count,
                COALESCE(SUM(COALESCE(p.stock, p.current_stock, 0)), 0) AS total_units
            FROM brands b
            LEFT JOIN products p ON LOWER(TRIM(p.brand)) = LOWER(TRIM(b.brand_name)) AND p.is_active = 1
            GROUP BY b.brand_id, b.brand_name, b.country_origin, b.specialty
            ORDER BY product_count DESC, total_units DESC, b.brand_name ASC
        `);
        res.json(brands);
    } catch (err) {
        next(err);
    }
};

/**
 * POST /api/inventory/brands
 * Adds a new brand to the master directory.
 */
exports.createBrand = async (req, res, next) => {
    try {
        const name = (req.body.name || req.body.brand_name || '').trim();
        const country = (req.body.country || req.body.country_origin || '').trim() || null;
        const specialty = (req.body.specialty || '').trim() || null;
        if (!name) {
            return res.status(422).json({ message: 'Brand name is required' });
        }
        const [existing] = await db.query('SELECT brand_id FROM brands WHERE LOWER(brand_name) = LOWER(?)', [name]);
        if (existing.length > 0) {
            return res.status(409).json({ message: `Brand "${name}" already exists` });
        }
        const [result] = await db.query('INSERT INTO brands (brand_name, country_origin, specialty, is_racing_brand, created_at) VALUES (?, ?, ?, 1, NOW())', [name, country, specialty]);
        res.status(201).json({ message: 'Brand created successfully', brand_id: result.insertId, brand_name: name });
    } catch (err) {
        next(err);
    }
};

/**
 * DELETE /api/inventory/brands/:id
 */
exports.deleteBrand = async (req, res, next) => {
    try {
        const id = Number(req.params.id);
        const [brandRows] = await db.query('SELECT brand_name FROM brands WHERE brand_id = ?', [id]);
        if (brandRows.length === 0) {
            return res.status(404).json({ message: 'Brand not found' });
        }
        const bName = brandRows[0].brand_name;
        const [prods] = await db.query('SELECT COUNT(*) AS cnt FROM products WHERE TRIM(brand) = ? AND is_active = 1', [bName]);

        const reassignTarget = (req.body?.reassignTo || req.query?.reassignTo || req.body?.reassign_brand_name || '').trim();

        if (prods[0].cnt > 0) {
            if (!reassignTarget) {
                return res.status(400).json({ 
                    message: `Brand "${bName}" has ${prods[0].cnt} products linked. Please specify a brand to reassign them to.`,
                    linkedCount: prods[0].cnt
                });
            }

            // Reassign linked products to target brand
            await db.query('UPDATE products SET brand = ? WHERE TRIM(brand) = ? AND is_active = 1', [reassignTarget, bName]);
        }

        await db.query('DELETE FROM brands WHERE brand_id = ?', [id]);
        res.json({ 
            message: prods[0].cnt > 0 
                ? `Brand "${bName}" removed. ${prods[0].cnt} products reassigned to "${reassignTarget}".`
                : `Brand "${bName}" removed successfully` 
        });
    } catch (err) {
        next(err);
    }
};

/**
 * PUT /api/inventory/brands/rename
 * Renames a brand across all products.
 */
exports.renameBrand = async (req, res, next) => {
    try {
        const oldName = (req.body.old_name || req.body.oldName || '').trim();
        const newName = (req.body.new_name || req.body.newName || '').trim();
        if (!oldName || !newName) {
            return res.status(422).json({ message: 'Old brand name and new brand name are required' });
        }
        const [result] = await db.query('UPDATE products SET brand = ? WHERE TRIM(brand) = ?', [newName, oldName]);
        await db.query('UPDATE brands SET brand_name = ? WHERE LOWER(brand_name) = LOWER(?)', [newName, oldName]);
        res.json({ message: `Brand "${oldName}" renamed to "${newName}" across ${result.affectedRows} products`, affected: result.affectedRows });
    } catch (err) {
        next(err);
    }
};

/**
 * POST /api/inventory/physical-audit
 * Applies batch adjustments for physical inventory count audit.
 */
exports.recordPhysicalAudit = async (req, res, next) => {
    const { audit_title, notes, items } = req.body;
    const userId = req.user?.id || null;
    const username = req.user?.username || 'admin';

    if (!Array.isArray(items) || items.length === 0) {
        return res.status(422).json({ message: 'Audit items list is required' });
    }

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();

        const auditRef = `AUDIT-${Date.now()}`;
        const discrepancies = [];
        let totalAdjustedUnits = 0;

        for (const item of items) {
            const pId = Number(item.product_id || item.id);
            const counted = Number(item.actual_count ?? item.counted_stock ?? item.counted);
            if (!pId || isNaN(counted) || counted < 0) continue;

            const [pRows] = await connection.query(
                'SELECT id, name, part_number, stock, current_stock, cost_price, is_serialized FROM products WHERE id = ? FOR UPDATE',
                [pId]
            );
            if (pRows.length === 0) continue;
            const prod = pRows[0];
            const currentSys = Number(prod.stock ?? prod.current_stock ?? 0);
            const diff = counted - currentSys;

            if (diff !== 0) {
                const moveType = diff > 0 ? 'ADJUSTMENT_ADD' : 'ADJUSTMENT_SUB';
                const movement = await applyMovement(connection, {
                    itemId: pId,
                    transactionType: moveType,
                    quantityChange: diff,
                    referenceNo: auditRef,
                    referenceType: 'PHYSICAL_AUDIT',
                    remarks: `Physical Audit [${audit_title || 'Weekly Count'}]: System was ${currentSys}, Counted ${counted} (Variance: ${diff > 0 ? '+' : ''}${diff}). Notes: ${notes || item.reason || 'Count reconciliation'}`,
                    createdBy: userId
                });

                discrepancies.push({
                    product_id: pId,
                    part_number: prod.part_number,
                    product_name: prod.name,
                    system_stock: currentSys,
                    counted_stock: counted,
                    variance: diff,
                    financial_impact: diff * Number(prod.cost_price || 0),
                    movement_id: movement.id
                });
                totalAdjustedUnits += Math.abs(diff);
            }
        }

        await connection.commit();

        res.status(200).json({
            message: discrepancies.length > 0 
                ? `Physical Inventory Audit completed! Reconciled ${discrepancies.length} discrepancy items (${totalAdjustedUnits} net units adjusted).`
                : 'Physical Inventory Audit completed! All physical counts matched system stock (0 discrepancies).',
            audit_reference: auditRef,
            discrepancies_count: discrepancies.length,
            total_adjusted_units: totalAdjustedUnits,
            discrepancies
        });
    } catch (err) {
        await connection.rollback();
        console.error('[receiveStock Error]:', err);
        return res.status(err.status || 500).json({
            success: false,
            message: err.message || 'Failed to submit receiving record',
            error: err.message
        });
    } finally {
        connection.release();
    }
};
