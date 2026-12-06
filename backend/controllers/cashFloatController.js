const db = require('../config/db');
const { logCashMovement, closePastDayActiveFloats } = require('../services/cashMovementService');
const mailer = require('../utils/mailer');

const FORMULA_EXPECTED_CASH_SQL = `GREATEST(0, COALESCE(NULLIF(cf.starting_cash, 0), cf.total_amount, 0) + COALESCE(cf.cash_sales, 0) - COALESCE(cf.cash_refunds, 0) - COALESCE(cf.petty_cash_expenses, 0) - COALESCE(cf.cash_drops, 0))`;
const LIVE_OR_IMMUTABLE_EXPECTED_SQL = `CASE WHEN cf.status = 'ACTIVE' THEN ${FORMULA_EXPECTED_CASH_SQL} ELSE COALESCE(NULLIF(cf.expected_cash, 0), ${FORMULA_EXPECTED_CASH_SQL}) END`;
const IMMUTABLE_OR_LEGACY_VARIANCE_SQL = `CASE WHEN COALESCE(cf.status, '') != 'ACTIVE' AND COALESCE(cf.expected_cash, 0) <= 0 AND cf.actual_cash IS NOT NULL AND ${FORMULA_EXPECTED_CASH_SQL} > 0 THEN ROUND(cf.actual_cash - ${FORMULA_EXPECTED_CASH_SQL}, 2) ELSE cf.shortage_overage END`;

const computeFormulaExpectedCash = (shift = {}) => {
    const startingCash = Number(shift.starting_cash) || Number(shift.total_amount) || 0;
    const cashSales = Number(shift.cash_sales ?? 0);
    const cashRefunds = Number(shift.cash_refunds ?? 0);
    const pettyExpenses = Number(shift.petty_cash_expenses ?? 0);
    const cashDrops = Number(shift.cash_drops ?? 0);
    return Math.max(0, Math.round((startingCash + cashSales - cashRefunds - pettyExpenses - cashDrops) * 100) / 100);
};

const computeExpectedDrawerCash = (shift = {}) => {
    const rawExpected = Number(shift.expected_cash || 0);
    if (rawExpected > 0) return Math.round(rawExpected * 100) / 100;
    return computeFormulaExpectedCash(shift);
};

let _ensuredCashFloats = false;
async function ensureCashFloatsTableExists() {
    if (_ensuredCashFloats) return;
    try {
        await db.query(`
            CREATE TABLE IF NOT EXISTS cash_floats (
                id INT AUTO_INCREMENT PRIMARY KEY,
                shift_code VARCHAR(50) NULL,
                staff_id INT NOT NULL,
                staff_username VARCHAR(50) NOT NULL,
                assigned_by_id INT NOT NULL,
                assigned_by_username VARCHAR(50) NOT NULL,
                total_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                starting_cash DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                current_cash_balance DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                cash_sales DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                gcash_sales DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                change_given DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                cash_refunds DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                petty_cash_expenses DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                expected_cash DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                actual_cash DECIMAL(12, 2) DEFAULT NULL,
                blind_count_entered DECIMAL(12, 2) DEFAULT NULL,
                shortage_overage DECIMAL(12, 2) DEFAULT NULL,
                sales_count INT NOT NULL DEFAULT 0,
                bills_1000 INT DEFAULT 0,
                bills_500 INT DEFAULT 0,
                bills_200 INT DEFAULT 0,
                bills_100 INT DEFAULT 0,
                bills_50 INT DEFAULT 0,
                bills_20 INT DEFAULT 0,
                coins_10 INT DEFAULT 0,
                coins_5 INT DEFAULT 0,
                coins_1 INT DEFAULT 0,
                status ENUM('ACTIVE', 'COMPLETED', 'RETURNED') NOT NULL DEFAULT 'ACTIVE',
                admin_signed_off TINYINT(1) DEFAULT 0,
                signed_off_by_id INT NULL,
                signed_off_by_name VARCHAR(100) NULL,
                signed_off_at DATETIME NULL,
                notes TEXT NULL,
                reconciliation_notes TEXT NULL,
                returned_notes TEXT NULL,
                returned_by_id INT NULL,
                returned_by_username VARCHAR(50) NULL,
                assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                completed_at DATETIME NULL,
                returned_at DATETIME NULL,
                INDEX idx_cf_staff (staff_id),
                INDEX idx_cf_status (status),
                INDEX idx_cf_assigned (assigned_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        await db.query(`
            CREATE TABLE IF NOT EXISTS cash_movements (
                id INT AUTO_INCREMENT PRIMARY KEY,
                cash_float_id INT NULL,
                staff_id INT NOT NULL,
                staff_username VARCHAR(50) NOT NULL,
                movement_type VARCHAR(50) NOT NULL,
                amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                balance_before DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                balance_after DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
                reference_id VARCHAR(100) NULL,
                notes TEXT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_cm_staff (staff_id),
                INDEX idx_cm_float (cash_float_id),
                INDEX idx_cm_created_at (created_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        // Check for missing columns in cash_floats
        const [cfCols] = await db.query('SHOW COLUMNS FROM cash_floats');
        const cfColNames = cfCols.map(c => c.Field);
        const missingCols = [
            { col: 'shift_code', def: 'VARCHAR(50) NULL' },
            { col: 'cash_drops', def: 'DECIMAL(12,2) NOT NULL DEFAULT 0.00' },
            { col: 'gcash_sales', def: 'DECIMAL(12,2) NOT NULL DEFAULT 0.00' },
            { col: 'petty_cash_expenses', def: 'DECIMAL(12,2) NOT NULL DEFAULT 0.00' },
            { col: 'blind_count_entered', def: 'DECIMAL(12,2) NULL' },
            { col: 'shortage_overage', def: 'DECIMAL(12,2) NULL' },
            { col: 'actual_cash', def: 'DECIMAL(12,2) NULL' },
            { col: 'completed_at', def: 'DATETIME NULL' },
            { col: 'returned_at', def: 'DATETIME NULL' },
            { col: 'reconciliation_notes', def: 'TEXT NULL' },
            { col: 'returned_notes', def: 'TEXT NULL' },
            { col: 'returned_by_id', def: 'INT NULL' },
            { col: 'returned_by_username', def: 'VARCHAR(50) NULL' },
            { col: 'admin_signed_off', def: 'TINYINT(1) DEFAULT 0' },
            { col: 'signed_off_by_id', def: 'INT NULL' },
            { col: 'signed_off_by_name', def: 'VARCHAR(100) NULL' },
            { col: 'signed_off_at', def: 'DATETIME NULL' },
            { col: 'bills_1000', def: 'INT DEFAULT 0' },
            { col: 'bills_500', def: 'INT DEFAULT 0' },
            { col: 'bills_200', def: 'INT DEFAULT 0' },
            { col: 'bills_100', def: 'INT DEFAULT 0' },
            { col: 'bills_50', def: 'INT DEFAULT 0' },
            { col: 'bills_20', def: 'INT DEFAULT 0' },
            { col: 'coins_10', def: 'INT DEFAULT 0' },
            { col: 'coins_5', def: 'INT DEFAULT 0' },
            { col: 'coins_1', def: 'INT DEFAULT 0' },
            { col: 'reopen_requested_at', def: 'DATETIME NULL' },
            { col: 'reopen_reason', def: 'VARCHAR(255) NULL' }
        ];
        for (const item of missingCols) {
            if (!cfColNames.includes(item.col)) {
                try {
                    await db.query(`ALTER TABLE cash_floats ADD COLUMN ${item.col} ${item.def}`);
                    cfColNames.push(item.col);
                } catch (colErr) {
                    // Ignore column already exists
                }
            }
        }

        // Ensure status column allows VARCHAR(30) so PENDING_REMIT and custom shift states work
        try {
            await db.query(`ALTER TABLE cash_floats MODIFY COLUMN status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'`);
        } catch (statusModErr) {
            // Ignore if already VARCHAR
        }

        // Align cash_floats collation with users table
        try {
            const [uCollRows] = await db.query(
                `SELECT TABLE_COLLATION FROM information_schema.TABLES
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`
            );
            const userCollation = uCollRows[0]?.TABLE_COLLATION || 'utf8mb4_unicode_ci';
            await db.query(`ALTER TABLE cash_floats CONVERT TO CHARACTER SET utf8mb4 COLLATE ${userCollation}`);
            await db.query(`ALTER TABLE cash_movements CONVERT TO CHARACTER SET utf8mb4 COLLATE ${userCollation}`);
        } catch (collErr) {
            // Ignore if already aligned
        }

        // Ensure active cashiers including @caron (gilmoore) are active and not deactivated
        try {
            await db.query(`
                UPDATE users 
                SET is_active = 1 
                WHERE LOWER(username) = 'caron' 
                   OR LOWER(full_name) LIKE '%gilmoore%'
            `);
        } catch (deactErr) {
            // Ignore if columns missing
        }
        // Normalize legacy truncated statuses and backfill historical zeroed expected_cash rows once
        try {
            await db.query(`
                UPDATE cash_floats
                SET status = 'COMPLETED'
                WHERE (status = '' OR status IS NULL) AND actual_cash IS NOT NULL
            `);
            await db.query(`
                UPDATE cash_floats
                SET status = 'COMPLETED',
                    actual_cash = COALESCE(actual_cash, expected_cash, starting_cash, 0),
                    shortage_overage = COALESCE(shortage_overage, 0)
                WHERE (status = '' OR status IS NULL) AND actual_cash IS NULL
            `);
            const [legacyZeroRows] = await db.query(`
                SELECT id, starting_cash, total_amount, cash_sales, cash_refunds, petty_cash_expenses, cash_drops, actual_cash, shortage_overage
                FROM cash_floats
                WHERE COALESCE(status, '') != 'ACTIVE' AND COALESCE(expected_cash, 0) <= 0
            `);
            for (const r of legacyZeroRows) {
                const exp = computeFormulaExpectedCash(r);
                if (exp > 0) {
                    const variance = r.actual_cash !== null && r.actual_cash !== undefined
                        ? Math.round((Number(r.actual_cash) - exp) * 100) / 100
                        : r.shortage_overage;
                    await db.query(
                        'UPDATE cash_floats SET expected_cash = ?, shortage_overage = ? WHERE id = ?',
                        [exp, variance, r.id]
                    );
                }
            }
        } catch (backfillErr) {
            console.warn('[cashFloat backfill notice]:', backfillErr.message);
        }
        _ensuredCashFloats = true;
    } catch (e) {
        console.warn('[ensureCashFloatsTableExists notice]:', e.message);
    }
}

/**
 * GET /api/cash-float/staff-list
 * Returns all active staff / cashiers with their current active shift float status
 */
exports.getStaffList = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        await closePastDayActiveFloats();
        const query = `
            SELECT 
                u.id, 
                u.username, 
                u.full_name, 
                u.role,
                cf.id AS active_float_id,
                cf.shift_code AS active_shift_code,
                cf.status AS active_shift_status,
                COALESCE(cf.starting_cash, cf.total_amount, 0) AS active_starting_cash,
                COALESCE(cf.current_cash_balance, cf.starting_cash, cf.total_amount, 0) AS active_cash_balance,
                COALESCE(cf.cash_sales, 0) AS active_cash_sales,
                COALESCE(cf.gcash_sales, 0) AS active_gcash_sales,
                COALESCE(cf.change_given, 0) AS active_change_given,
                COALESCE(cf.cash_refunds, 0) AS active_cash_refunds,
                COALESCE(cf.cash_drops, 0) AS active_cash_drops,
                COALESCE(cf.petty_cash_expenses, 0) AS active_petty_cash_expenses,
                COALESCE(cf.sales_count, 0) AS active_sales_count,
                cf.expected_cash AS active_expected_cash,
                cf.actual_cash AS active_actual_cash,
                cf.shortage_overage AS active_shortage_overage,
                cf.admin_signed_off AS active_admin_signed_off,
                cf.notes AS active_notes,
                cf.assigned_at AS active_float_assigned_at,
                cf.completed_at AS active_float_completed_at,
                cf.assigned_by_username AS active_float_assigned_by,
                cf.reopen_requested_at AS active_reopen_requested_at,
                cf.reopen_reason AS active_reopen_reason,
                last_cf.assigned_at AS last_shift_assigned_at,
                last_cf.completed_at AS last_shift_completed_at,
                last_cf.status AS last_shift_status
            FROM users u
            LEFT JOIN cash_floats cf ON cf.id = (
                SELECT id FROM cash_floats 
                WHERE (staff_id = u.id OR CONVERT(staff_username USING utf8mb4) = CONVERT(u.username USING utf8mb4))
                  AND status IN ('ACTIVE', 'PENDING_REMIT')
                ORDER BY assigned_at DESC 
                LIMIT 1
            )
            LEFT JOIN cash_floats last_cf ON last_cf.id = (
                SELECT id FROM cash_floats 
                WHERE (staff_id = u.id OR CONVERT(staff_username USING utf8mb4) = CONVERT(u.username USING utf8mb4))
                  AND status = 'COMPLETED'
                  AND TIMESTAMPDIFF(SECOND, assigned_at, COALESCE(completed_at, NOW())) >= 60
                ORDER BY assigned_at DESC 
                LIMIT 1
            )
            WHERE (
                (LOWER(COALESCE(u.role, '')) NOT LIKE '%admin%' AND LOWER(u.username) NOT IN ('test') AND LOWER(COALESCE(u.full_name, '')) NOT LIKE '%test%')
                OR cf.id IS NOT NULL
            )
            ORDER BY (cf.status = 'PENDING_REMIT') DESC, (cf.status = 'ACTIVE') DESC, u.username ASC
        `;
        const [staff] = await db.query(query);

        // Ensure any active or pending_remit cash_floats whose staff_id might be orphaned or unlinked are also included
        const returnedFloatIds = new Set(staff.map(s => s.active_float_id).filter(Boolean));
        const [orphanFloats] = await db.query(`
            SELECT 
                cf.id AS active_float_id,
                cf.shift_code AS active_shift_code,
                cf.status AS active_shift_status,
                cf.staff_id AS id,
                COALESCE(cf.staff_username, 'staff') AS username,
                COALESCE(cf.staff_username, 'Staff Member') AS full_name,
                'cashier' AS role,
                COALESCE(cf.starting_cash, cf.total_amount, 0) AS active_starting_cash,
                COALESCE(cf.current_cash_balance, cf.starting_cash, cf.total_amount, 0) AS active_cash_balance,
                COALESCE(cf.cash_sales, 0) AS active_cash_sales,
                COALESCE(cf.gcash_sales, 0) AS active_gcash_sales,
                COALESCE(cf.change_given, 0) AS active_change_given,
                COALESCE(cf.cash_refunds, 0) AS active_cash_refunds,
                COALESCE(cf.cash_drops, 0) AS active_cash_drops,
                COALESCE(cf.petty_cash_expenses, 0) AS active_petty_cash_expenses,
                COALESCE(cf.sales_count, 0) AS active_sales_count,
                cf.expected_cash AS active_expected_cash,
                cf.actual_cash AS active_actual_cash,
                cf.shortage_overage AS active_shortage_overage,
                cf.admin_signed_off AS active_admin_signed_off,
                cf.notes AS active_notes,
                cf.assigned_at AS active_float_assigned_at,
                cf.completed_at AS active_float_completed_at,
                cf.assigned_by_username AS active_float_assigned_by,
                cf.reopen_requested_at AS active_reopen_requested_at,
                cf.reopen_reason AS active_reopen_reason
            FROM cash_floats cf
            WHERE cf.status IN ('ACTIVE', 'PENDING_REMIT')
        `);

        for (const orphan of orphanFloats) {
            if (!returnedFloatIds.has(orphan.active_float_id)) {
                staff.unshift(orphan);
            }
        }

        res.json(staff);
    } catch (err) {
        console.error('Error fetching staff list for cash float:', err);
        res.status(500).json({ message: 'Failed to retrieve staff list.' });
    }
};

/**
 * GET /api/cash-float/summary
 * Returns overall cash float summary across all active staff shifts
 */
exports.getSummary = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        await closePastDayActiveFloats();
        const [rows] = await db.query(`
            SELECT 
                COUNT(id) AS active_count,
                COALESCE(SUM(COALESCE(starting_cash, total_amount, 0)), 0) AS total_starting_cash,
                COALESCE(SUM(COALESCE(cash_sales, 0)), 0) AS total_cash_sales,
                COALESCE(SUM(COALESCE(cash_refunds, 0)), 0) AS total_cash_refunds,
                COALESCE(SUM(COALESCE(cash_drops, 0)), 0) AS total_cash_drops,
                COALESCE(SUM(COALESCE(current_cash_balance, starting_cash, total_amount, 0)), 0) AS total_drawer_balance
            FROM cash_floats
            WHERE status = 'ACTIVE'
        `);
        const row = rows[0] || {};

        // Active shift details if staff is active
        const [activeRows] = await db.query(`
            SELECT cf.shift_code, cf.staff_username, cf.assigned_at, u.full_name
            FROM cash_floats cf
            LEFT JOIN users u ON cf.staff_id = u.id
            WHERE cf.status = 'ACTIVE'
            ORDER BY cf.assigned_at DESC
            LIMIT 1
        `);
        const activeShift = activeRows[0] || null;

        // Pending remittances count and amount
        const [pendingRows] = await db.query(`
            SELECT 
                COUNT(id) AS pending_count,
                COALESCE(SUM(COALESCE(actual_cash, blind_count_entered, expected_cash, 0)), 0) AS pending_amount,
                SUM(CASE WHEN status = 'PENDING_REMIT' THEN 1 ELSE 0 END) AS pending_remit_count,
                COALESCE(SUM(CASE WHEN status = 'PENDING_REMIT' THEN COALESCE(actual_cash, blind_count_entered, expected_cash, 0) ELSE 0 END), 0) AS pending_remit_amount
            FROM cash_floats
            WHERE status = 'PENDING_REMIT' OR (status = 'COMPLETED' AND admin_signed_off = 0)
        `);
        const pending = pendingRows[0] || {};

        const [pendingShiftRows] = await db.query(`
            SELECT
                cf.id,
                cf.shift_code,
                cf.staff_id,
                cf.staff_username,
                u.full_name AS staff_full_name,
                cf.status,
                COALESCE(cf.starting_cash, cf.total_amount, 0) AS starting_cash,
                COALESCE(NULLIF(cf.expected_cash, 0), ${FORMULA_EXPECTED_CASH_SQL}) AS expected_cash,
                COALESCE(cf.actual_cash, cf.blind_count_entered, cf.expected_cash, 0) AS actual_cash,
                cf.blind_count_entered,
                COALESCE(cf.gcash_sales, 0) AS gcash_sales,
                COALESCE(cf.shortage_overage, 0) AS shortage_overage,
                cf.assigned_at,
                cf.completed_at,
                cf.returned_at
            FROM cash_floats cf
            LEFT JOIN users u ON cf.staff_id = u.id
            WHERE cf.status = 'PENDING_REMIT' OR (cf.status = 'COMPLETED' AND cf.admin_signed_off = 0)
            ORDER BY (cf.status = 'PENDING_REMIT') DESC, cf.assigned_at DESC, cf.id DESC
        `);

        const pendingShifts = pendingShiftRows.map(s => ({
            id: s.id,
            shift_code: s.shift_code,
            staff_id: s.staff_id,
            staff_username: s.staff_username,
            staff_full_name: s.staff_full_name,
            status: s.status,
            starting_cash: Number(s.starting_cash || 0),
            expected_cash: Number(s.expected_cash || 0),
            actual_cash: Number(s.actual_cash || 0),
            blind_count_entered: s.blind_count_entered !== null && s.blind_count_entered !== undefined ? Number(s.blind_count_entered) : null,
            gcash_sales: Number(s.gcash_sales || 0),
            shortage_overage: Number(s.shortage_overage || 0),
            assigned_at: s.assigned_at,
            completed_at: s.completed_at,
            returned_at: s.returned_at
        }));

        res.json({
            activeCount: Number(row.active_count || 0),
            totalStartingCash: Number(row.total_starting_cash || 0),
            totalCashSales: Number(row.total_cash_sales || 0),
            totalCashRefunds: Number(row.total_cash_refunds || 0),
            totalCashDrops: Number(row.total_cash_drops || 0),
            totalDrawerBalance: Number(row.total_drawer_balance || 0),
            activeStaffName: activeShift ? (activeShift.full_name || activeShift.staff_username) : null,
            activeStaffUsername: activeShift ? activeShift.staff_username : null,
            activeShiftCode: activeShift ? activeShift.shift_code : null,
            activeStartTime: activeShift ? activeShift.assigned_at : null,
            pendingSignOffCount: Number(pending.pending_count || 0),
            pendingSignOffAmount: Number(pending.pending_amount || 0),
            pendingRemitCount: Number(pending.pending_remit_count || 0),
            pendingRemitAmount: Number(pending.pending_remit_amount || 0),
            pendingShifts
        });
    } catch (err) {
        console.error('Error fetching cash float summary:', err);
        res.status(500).json({ message: 'Failed to retrieve cash float summary.' });
    }
};

/**
 * GET /api/cash-float
 * List all cash float shift records with filters (status, staff_id, date, search)
 */
exports.getCashFloats = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        const { status, staff_id, date, search } = req.query;
        let conditions = [];
        let params = [];

        const userRole = (req.user?.role || '').toLowerCase();
        const currentUserId = req.user?.id;

        // Staff / Cashier role is strictly scoped to their own shift count records
        if (userRole !== 'admin') {
            conditions.push('cf.staff_id = ?');
            params.push(currentUserId);
        } else if (staff_id && staff_id !== 'ALL') {
            conditions.push('cf.staff_id = ?');
            params.push(staff_id);
        }

        if (status && status !== 'ALL') {
            const upperStatus = status.toUpperCase();
            if (upperStatus === 'COMPLETED') {
                conditions.push("(cf.status IN ('COMPLETED', 'RETURNED') OR cf.admin_signed_off = 1)");
            } else {
                conditions.push('cf.status = ?');
                params.push(upperStatus);
            }
        }

        if (date && date.trim()) {
            conditions.push('DATE(cf.assigned_at) = ?');
            params.push(date.trim());
        }

        if (search && search.trim()) {
            const raw = search.trim();
            const s = `%${raw}%`;
            conditions.push(`(
                cf.staff_username LIKE ?
                OR u.full_name LIKE ?
                OR cf.assigned_by_username LIKE ?
                OR cf.shift_code LIKE ?
                OR CONCAT('SHIFT-', LPAD(cf.id, 3, '0')) LIKE ?
                OR CONCAT('SH-', LPAD(cf.id, 3, '0')) LIKE ?
                OR CAST(cf.id AS CHAR) = ?
            )`);
            params.push(s, s, s, s, s, s, raw);
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

        const query = `
            SELECT 
                cf.*,
                COALESCE(cf.shift_code, CONCAT('SHIFT-', LPAD(cf.id, 3, '0'))) AS shift_code,
                COALESCE(NULLIF(cf.starting_cash, 0), cf.total_amount, 0) AS starting_cash,
                COALESCE(cf.current_cash_balance, cf.starting_cash, cf.total_amount, 0) AS current_cash_balance,
                ${LIVE_OR_IMMUTABLE_EXPECTED_SQL} AS expected_cash,
                ${IMMUTABLE_OR_LEGACY_VARIANCE_SQL} AS shortage_overage,
                COALESCE(cf.gcash_sales, 0) AS gcash_sales,
                COALESCE(cf.petty_cash_expenses, 0) AS petty_cash_expenses,
                u.full_name AS staff_full_name,
                u.role AS staff_role
            FROM cash_floats cf
            LEFT JOIN users u ON cf.staff_id = u.id
            ${whereClause}
            ORDER BY cf.assigned_at DESC, cf.id DESC
        `;

        const [records] = await db.query(query, params);
        res.json(records);
    } catch (err) {
        console.error('Error fetching cash floats:', err);
        res.status(500).json({ message: 'Failed to retrieve cash float records.' });
    }
};

/**
 * GET /api/cash-float/my-float
 * Returns the currently active cash float for the logged-in staff member's shift for today.
 * Strictly defaults to ₱0.00 until Admin explicitly assigns cash float.
 */
exports.getMyCashFloat = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        await closePastDayActiveFloats();
        const staffId = req.user.id;
        const isAdmin = (req.user.role || '').toLowerCase() === 'admin';

        let [floats] = await db.query(
            `SELECT 
                cf.*,
                COALESCE(cf.starting_cash, cf.total_amount, 0) AS starting_cash,
                COALESCE(cf.current_cash_balance, cf.starting_cash, cf.total_amount, 0) AS current_cash_balance,
                ${LIVE_OR_IMMUTABLE_EXPECTED_SQL} AS expected_cash,
                cf.shortage_overage AS shortage_overage
             FROM cash_floats cf 
             WHERE cf.staff_id = ? 
               AND cf.status IN ('ACTIVE', 'PENDING_REMIT')
             ORDER BY cf.assigned_at DESC LIMIT 1`,
            [staffId]
        );

        // If requester is Admin and has no individual float, check store-wide active drawer so Admin can inspect register state
        if (floats.length === 0 && isAdmin) {
            const [storeActive] = await db.query(
                `SELECT 
                    cf.*,
                    COALESCE(cf.starting_cash, cf.total_amount, 0) AS starting_cash,
                    COALESCE(cf.current_cash_balance, cf.starting_cash, cf.total_amount, 0) AS current_cash_balance,
                    ${LIVE_OR_IMMUTABLE_EXPECTED_SQL} AS expected_cash,
                    cf.shortage_overage AS shortage_overage
                 FROM cash_floats cf 
                 WHERE cf.status IN ('ACTIVE', 'PENDING_REMIT')
                 ORDER BY cf.assigned_at DESC LIMIT 1`
            );
            if (storeActive.length > 0) {
                const floatRecord = storeActive[0];
                return res.json({ 
                    activeFloat: floatRecord.status === 'ACTIVE' ? { ...floatRecord, isStoreDrawer: true } : null,
                    shiftRecord: { ...floatRecord, isStoreDrawer: true },
                    status: floatRecord.status,
                    isStoreDrawer: true,
                    assignedCashier: floatRecord.staff_username
                });
            }
        }

        if (floats.length === 0) {
            return res.json({ 
                activeFloat: null,
                status: 'NO_SHIFT',
                starting_cash: 0.00,
                current_cash_balance: 0.00,
                message: 'No active cash float assigned.'
            });
        }

        const floatRecord = floats[0];
        res.json({ 
            activeFloat: floatRecord.status === 'ACTIVE' ? floatRecord : null,
            shiftRecord: floatRecord,
            status: floatRecord.status
        });
    } catch (err) {
        console.error('Error fetching my cash float:', err);
        res.status(500).json({ message: 'Failed to retrieve your cash float.' });
    }
};

/**
 * POST /api/cash-float/assign
 * Assign starting change money (panukli) to a staff member for their shift
 * Clean & simplified: Staff ID, Starting Cash Amount, Notes
 */
exports.assignCashFloat = async (req, res) => {
    try {
        await closePastDayActiveFloats();
        const adminId = req.user.id;
        const adminUsername = req.user.username;
        const { staff_id, starting_cash, amount, notes } = req.body;

        if (!staff_id) {
            return res.status(400).json({ message: 'Please select a staff member to assign cash float.' });
        }

        const rawAmount = starting_cash !== undefined ? starting_cash : amount;
        const numStartingCash = Math.round(Number(rawAmount) * 100) / 100;

        if (!Number.isFinite(numStartingCash) || numStartingCash <= 0) {
            return res.status(400).json({ message: 'Starting Cash Amount (Panukli) must be a valid amount greater than ₱0.00.' });
        }

        // Verify staff user exists
        const [users] = await db.query('SELECT id, username, full_name, role FROM users WHERE id = ?', [staff_id]);
        if (users.length === 0) {
            return res.status(404).json({ message: 'Selected staff member does not exist.' });
        }
        const staffUser = users[0];

        // Dynamic Staff Float Assignment / Live Drawer Adjustment for TODAY's active shift:
        // If the staff member already has an ACTIVE float for today, update it in real time without creating duplicates.
        // Formula: Current Cash in Drawer = New Starting Cash + Cash Sales - Cash Refunds
        const [existingActive] = await db.query(
            `SELECT id, starting_cash, total_amount, current_cash_balance, cash_sales, cash_refunds, assigned_at, notes 
             FROM cash_floats 
             WHERE staff_id = ? 
               AND status = 'ACTIVE'
             ORDER BY assigned_at DESC LIMIT 1`,
            [staff_id]
        );

        if (existingActive.length > 0) {
            const activeFloat = existingActive[0];
            const netCashSales = Number(activeFloat.cash_sales || 0) - Number(activeFloat.cash_refunds || 0);
            const newCurrentBalance = Math.round((numStartingCash + netCashSales) * 100) / 100;
            const updatedNotes = notes !== undefined ? (notes ? notes.trim() : null) : activeFloat.notes;

            await db.query(`
                UPDATE cash_floats SET
                    starting_cash = ?,
                    total_amount = ?,
                    current_cash_balance = ?,
                    expected_cash = ?,
                    notes = ?,
                    assigned_by_id = ?,
                    assigned_by_username = ?
                WHERE id = ?
            `, [
                numStartingCash,
                numStartingCash,
                newCurrentBalance,
                newCurrentBalance,
                updatedNotes,
                adminId,
                adminUsername,
                activeFloat.id
            ]);

            // Record cash movement for starting cash adjustment
            await logCashMovement(db, {
                cashFloatId: activeFloat.id,
                staffId: staff_id,
                staffUsername: staffUser.username,
                movementType: 'DRAWER_ADJUST',
                amount: numStartingCash,
                balanceBefore: activeFloat.current_cash_balance,
                balanceAfter: newCurrentBalance,
                referenceId: `ADJUST-${activeFloat.id}`,
                notes: `Admin adjusted starting cash float to ₱${numStartingCash.toFixed(2)}`
            });

            const [updatedRecord] = await db.query('SELECT * FROM cash_floats WHERE id = ?', [activeFloat.id]);

            return res.json({
                message: `Active cash float for ${staffUser.username} updated to ₱${numStartingCash.toLocaleString('en-US', { minimumFractionDigits: 2 })}. Drawer balance is now ₱${newCurrentBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}.`,
                cashFloat: updatedRecord[0],
                isUpdated: true
            });
        }

        const insertQuery = `
            INSERT INTO cash_floats (
                staff_id, staff_username, assigned_by_id, assigned_by_username,
                starting_cash, total_amount,
                current_cash_balance, expected_cash,
                cash_sales, change_given, cash_refunds, sales_count,
                status, notes, assigned_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0.00, 0.00, 0.00, 0, 'ACTIVE', ?, NOW())
        `;

        const [result] = await db.query(insertQuery, [
            staff_id,
            staffUser.username,
            adminId,
            adminUsername,
            numStartingCash,
            numStartingCash,
            numStartingCash, // initially equal to Starting Cash
            numStartingCash, // expected starts at starting cash
            notes ? notes.trim() : null
        ]);

        const newFloatId = result.insertId;

        // Record initial cash movement for new shift starting float
        await logCashMovement(db, {
            cashFloatId: newFloatId,
            staffId: staff_id,
            staffUsername: staffUser.username,
            movementType: 'FLOAT_ASSIGN',
            amount: numStartingCash,
            balanceBefore: 0.00,
            balanceAfter: numStartingCash,
            referenceId: `FLOAT-${newFloatId}`,
            notes: `Admin initialized starting panukli for today: ₱${numStartingCash.toFixed(2)}`
        });

        const [newRecord] = await db.query('SELECT * FROM cash_floats WHERE id = ?', [newFloatId]);

        res.status(201).json({
            message: `Successfully assigned ₱${numStartingCash.toLocaleString('en-US', { minimumFractionDigits: 2 })} starting cash float to ${staffUser.username}.`,
            cashFloat: newRecord[0]
        });
    } catch (err) {
        console.error('Error assigning cash float:', err);
        res.status(500).json({ message: 'Failed to assign cash float.' });
    }
};

/**
 * PUT /api/cash-float/:id
 * Update an existing active cash float assignment or adjust live drawer balance.
 */
exports.updateCashFloat = async (req, res) => {
    try {
        const adminId = req.user.id;
        const adminUsername = req.user.username;
        const floatId = req.params.id;
        const { starting_cash, amount, notes } = req.body;

        const [records] = await db.query('SELECT * FROM cash_floats WHERE id = ?', [floatId]);
        if (records.length === 0) {
            return res.status(404).json({ message: 'Cash float record not found.' });
        }

        const currentFloat = records[0];

        if (currentFloat.status !== 'ACTIVE') {
            return res.status(400).json({ message: 'Only active cash float shifts can be edited.' });
        }

        const rawAmount = starting_cash !== undefined ? starting_cash : amount;
        const numStartingCash = rawAmount !== undefined 
            ? Math.round(Number(rawAmount) * 100) / 100 
            : currentFloat.starting_cash;

        if (!Number.isFinite(numStartingCash) || numStartingCash <= 0) {
            return res.status(400).json({ message: 'Starting Cash Amount must be greater than ₱0.00.' });
        }

        // Live Drawer Adjustment:
        // Current Cash in Drawer = New Starting Cash + Net Cash Sales - Cash Refunds
        const netCashSales = Number(currentFloat.cash_sales || 0) - Number(currentFloat.cash_refunds || 0);
        const newCurrentBalance = Math.round((numStartingCash + netCashSales) * 100) / 100;

        const updateQuery = `
            UPDATE cash_floats SET
                starting_cash = ?,
                total_amount = ?,
                current_cash_balance = ?,
                expected_cash = ?,
                notes = ?,
                assigned_by_id = ?,
                assigned_by_username = ?
            WHERE id = ?
        `;

        await db.query(updateQuery, [
            numStartingCash,
            numStartingCash,
            newCurrentBalance,
            newCurrentBalance,
            notes !== undefined ? (notes ? notes.trim() : null) : currentFloat.notes,
            adminId,
            adminUsername,
            floatId
        ]);

        const [updated] = await db.query('SELECT * FROM cash_floats WHERE id = ?', [floatId]);

        res.json({
            message: `Cash float updated successfully. Starting cash is ₱${numStartingCash.toLocaleString('en-US', { minimumFractionDigits: 2 })}, drawer balance adjusted to ₱${newCurrentBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}.`,
            cashFloat: updated[0]
        });
    } catch (err) {
        console.error('Error updating cash float:', err);
        res.status(500).json({ message: 'Failed to update cash float.' });
    }
};

/**
 * PUT /api/cash-float/:id/reconcile
 * End of Shift Reconciliation
 * Display: Starting Cash, Cash Sales, Change Given, Cash Refunds, Expected Cash
 * Input: Actual Cash Count
 * Formula: Expected Cash = Starting Cash + Cash Sales - Change Given - Cash Refunds
 * Shortage / Overage = Actual Cash - Expected Cash
 */
exports.reconcileShift = async (req, res) => {
    try {
        const adminId = req.user.id;
        const adminUsername = req.user.username;
        const floatId = req.params.id;
        const { actual_cash, reconciliation_notes, status = 'COMPLETED' } = req.body;

        const [records] = await db.query('SELECT * FROM cash_floats WHERE id = ?', [floatId]);
        if (records.length === 0) {
            return res.status(404).json({ message: 'Cash float record not found.' });
        }

        const currentFloat = records[0];
        if (currentFloat.status === 'COMPLETED' || currentFloat.status === 'RETURNED') {
            return res.status(400).json({ message: 'This shift has already been reconciled and completed.' });
        }

        const startingCash = Number(currentFloat.starting_cash || currentFloat.total_amount || 0);
        const cashSales = Number(currentFloat.cash_sales || 0);
        const changeGiven = Number(currentFloat.change_given || 0);
        const cashRefunds = Number(currentFloat.cash_refunds || 0);

        // Expected Cash formula: Starting Cash + Cash Sales - Cash Refunds - Petty Cash Expenses - Cash Drops
        const expectedCash = computeFormulaExpectedCash(currentFloat);

        const numActualCash = actual_cash !== undefined && actual_cash !== '' && actual_cash !== null
            ? Math.round(Number(actual_cash) * 100) / 100
            : expectedCash;

        const shortageOverage = Math.round((numActualCash - expectedCash) * 100) / 100;

        const finalStatus = status === 'RETURNED' ? 'RETURNED' : 'COMPLETED';

        const updateQuery = `
            UPDATE cash_floats SET
                actual_cash = ?,
                expected_cash = ?,
                shortage_overage = ?,
                status = ?,
                completed_at = NOW(),
                returned_at = NOW(),
                returned_by_id = ?,
                returned_by_username = ?,
                reconciliation_notes = ?,
                returned_notes = ?
            WHERE id = ?
        `;

        await db.query(updateQuery, [
            numActualCash,
            expectedCash,
            shortageOverage,
            finalStatus,
            adminId,
            adminUsername,
            reconciliation_notes ? reconciliation_notes.trim() : 'End of shift reconciliation completed.',
            reconciliation_notes ? reconciliation_notes.trim() : 'Cash float returned to safe.',
            floatId
        ]);

        // Record end-of-shift reconciliation cash movement
        await logCashMovement(db, {
            cashFloatId: floatId,
            staffId: currentFloat.staff_id,
            staffUsername: currentFloat.staff_username,
            movementType: 'SHIFT_RECONCILE',
            amount: numActualCash,
            balanceBefore: currentFloat.current_cash_balance,
            balanceAfter: 0.00,
            referenceId: `RECON-${floatId}`,
            notes: `Shift closed as ${finalStatus}. Expected: ₱${expectedCash.toFixed(2)}, Actual: ₱${numActualCash.toFixed(2)}, Short/Over: ₱${shortageOverage.toFixed(2)}`
        });

        const [updated] = await db.query('SELECT * FROM cash_floats WHERE id = ?', [floatId]);

        res.json({
            message: `Shift for ${currentFloat.staff_username} successfully reconciled and marked as ${finalStatus}.`,
            cashFloat: updated[0],
            reconciliation: {
                startingCash,
                cashSales,
                changeGiven,
                cashRefunds,
                expectedCash,
                actualCash: numActualCash,
                shortageOverage
            }
        });
    } catch (err) {
        console.error('Error reconciling cash float shift:', err);
        res.status(500).json({ message: 'Failed to reconcile shift.' });
    }
};

/**
 * PUT /api/cash-float/:id/return (Legacy / Direct Alias to reconcileShift)
 */
exports.returnCashFloat = async (req, res) => {
    return exports.reconcileShift(req, res);
};

/**
 * GET /api/cash-float/:id
 * Retrieve single float record with shift reconciliation details
 */
exports.getCashFloatById = async (req, res) => {
    try {
        const floatId = req.params.id;
        const [records] = await db.query(`
            SELECT 
                cf.*,
                COALESCE(NULLIF(cf.starting_cash, 0), cf.total_amount, 0) AS starting_cash,
                COALESCE(cf.current_cash_balance, cf.starting_cash, cf.total_amount, 0) AS current_cash_balance,
                ${LIVE_OR_IMMUTABLE_EXPECTED_SQL} AS expected_cash,
                ${IMMUTABLE_OR_LEGACY_VARIANCE_SQL} AS shortage_overage,
                u.full_name AS staff_full_name,
                u.role AS staff_role
            FROM cash_floats cf
            LEFT JOIN users u ON cf.staff_id = u.id
            WHERE cf.id = ? OR cf.staff_id = ?
            ORDER BY (cf.id = ?) DESC, cf.assigned_at DESC, cf.id DESC LIMIT 1
        `, [floatId, floatId, floatId]);

        if (records.length === 0) {
            return res.status(404).json({ message: 'Cash float record not found.' });
        }

        const shift = records[0];

        // Fetch GCash sales for this shift
        let gcashSalesList = [];
        try {
            const [sales] = await db.query(`
                SELECT id, receipt_no, order_number, total_amount, 
                       COALESCE(gcash_amount, total_amount) AS gcash_amount,
                       COALESCE(gcash_ref_no, payment_reference) AS gcash_reference,
                       customer_name, sale_date
                FROM sales
                WHERE (user_id = ? OR cashier_id = ?)
                  AND sale_date >= ?
                  AND (payment_method LIKE '%GCash%' OR payment_method LIKE '%Split%' OR gcash_ref_no IS NOT NULL)
                ORDER BY sale_date DESC
            `, [shift.staff_id, shift.staff_id, shift.assigned_at]);
            gcashSalesList = sales;
        } catch (sErr) {}

        res.json({
            ...shift,
            gcashTransactions: gcashSalesList
        });
    } catch (err) {
        console.error('Error fetching cash float details:', err);
        res.status(500).json({ message: 'Failed to retrieve cash float details.' });
    }
};

/**
 * POST /api/cash-float/open-shift
 * Open Shift: Cashier or Admin opens register and enters starting change fund
 */
exports.openShift = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        await closePastDayActiveFloats();
        const currentUserId = req.user.id;
        const currentUsername = req.user.username;
        const currentUserRole = (req.user.role || '').toLowerCase();
        const isAdmin = currentUserRole === 'admin';

        const {
            staff_id,
            starting_cash,
            amount,
            notes,
            bills_1000 = 0,
            bills_500 = 0,
            bills_200 = 0,
            bills_100 = 0,
            bills_50 = 0,
            bills_20 = 0,
            coins_10 = 0,
            coins_5 = 0,
            coins_1 = 0
        } = req.body;

        const targetStaffId = (isAdmin && staff_id) ? Number(staff_id) : currentUserId;

        // Fetch staff user details
        const [users] = await db.query('SELECT id, username, full_name, role FROM users WHERE id = ?', [targetStaffId]);
        if (users.length === 0) {
            return res.status(404).json({ message: 'Staff user account not found.' });
        }
        const staffUser = users[0];

        // Calculate denomination total if provided
        const denomTotal = (Number(bills_1000) * 1000) +
                           (Number(bills_500) * 500) +
                           (Number(bills_200) * 200) +
                           (Number(bills_100) * 100) +
                           (Number(bills_50) * 50) +
                           (Number(bills_20) * 20) +
                           (Number(coins_10) * 10) +
                           (Number(coins_5) * 5) +
                           (Number(coins_1) * 1);

        const rawAmount = starting_cash !== undefined ? starting_cash : (amount !== undefined ? amount : denomTotal);
        const numStartingCash = Math.round(Number(rawAmount) * 100) / 100;

        if (!Number.isFinite(numStartingCash) || numStartingCash <= 0) {
            return res.status(400).json({ message: 'Opening Cash Float (Starting Change Fund) must be a valid amount greater than ₱0.00.' });
        }

        // Enforce Single Active Shift Constraint across the whole drawer system
        const [existingActive] = await db.query(
            "SELECT * FROM cash_floats WHERE status IN ('ACTIVE', 'PENDING_REMIT') ORDER BY assigned_at DESC LIMIT 1"
        );

        if (existingActive.length > 0) {
            const activeShift = existingActive[0];

            // If existing shift is in PENDING_REMIT (cashier submitted preliminary closing count)
            // and Admin requested to auto-sign off the pending remittance before opening the new shift
            if (activeShift.status === 'PENDING_REMIT' && (req.body.auto_sign_off_pending || req.body.sign_off_pending_first)) {
                const expCash = computeExpectedDrawerCash(activeShift);
                const numVerifiedCash = Number(activeShift.actual_cash || activeShift.blind_count_entered || expCash || 0);
                const variance = Math.round((numVerifiedCash - expCash) * 100) / 100;

                await db.query(`
                    UPDATE cash_floats SET
                        expected_cash = COALESCE(NULLIF(expected_cash, 0), ?),
                        actual_cash = ?,
                        shortage_overage = ?,
                        status = 'COMPLETED',
                        admin_signed_off = 1,
                        signed_off_by_id = ?,
                        signed_off_by_name = ?,
                        signed_off_at = NOW(),
                        completed_at = COALESCE(completed_at, NOW()),
                        returned_at = COALESCE(returned_at, NOW()),
                        returned_notes = CONCAT(COALESCE(returned_notes, ''), ' | Auto Signed-Off by Admin upon opening new shift')
                    WHERE id = ?
                `, [expCash, numVerifiedCash, variance, currentUserId, currentUsername, activeShift.id]);

                if (activeShift.staff_id) {
                    try {
                        await db.query('UPDATE users SET is_logged_in = 0 WHERE id = ?', [activeShift.staff_id]);
                    } catch (e) {}
                }
            } else if (activeShift.status === 'PENDING_REMIT') {
                return res.status(400).json({
                    message: `Cash drawer is currently awaiting Admin sign-off for @${activeShift.staff_username || 'cashier'} (${activeShift.shift_code || 'SHIFT-' + activeShift.id}). Please verify and sign off that shift before opening a new one.`,
                    isPendingRemit: true,
                    pendingShift: activeShift
                });
            } else if (Number(activeShift.staff_id) !== Number(targetStaffId)) {
                return res.status(400).json({
                    message: `Cash drawer is currently active for @${activeShift.staff_username || 'another cashier'} (${activeShift.shift_code || 'SHIFT-' + activeShift.id}). Please complete and sign off that shift before opening a new one.`,
                    isPendingRemit: false,
                    pendingShift: activeShift
                });
            } else {
                return res.status(200).json({
                    message: `Active shift already open for ${staffUser.username} (${activeShift.shift_code || 'SHIFT-' + activeShift.id}).`,
                    cashFloat: activeShift,
                    isExisting: true
                });
            }
        }

        // Generate shift code e.g. SHIFT-005
        const [maxIdRow] = await db.query('SELECT MAX(id) as max_id FROM cash_floats');
        const nextId = (maxIdRow[0]?.max_id || 0) + 1;
        const shiftCode = `SHIFT-${String(nextId).padStart(3, '0')}`;

        const insertQuery = `
            INSERT INTO cash_floats (
                shift_code, staff_id, staff_username, assigned_by_id, assigned_by_username,
                starting_cash, total_amount, current_cash_balance, expected_cash,
                cash_sales, gcash_sales, change_given, cash_refunds, petty_cash_expenses, sales_count,
                bills_1000, bills_500, bills_200, bills_100, bills_50, bills_20,
                coins_10, coins_5, coins_1, status, admin_signed_off, notes, assigned_at
            ) VALUES (
                ?, ?, ?, ?, ?,
                ?, ?, ?, ?,
                0.00, 0.00, 0.00, 0.00, 0.00, 0,
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, 'ACTIVE', 0, ?, NOW()
            )
        `;

        const [result] = await db.query(insertQuery, [
            shiftCode,
            targetStaffId,
            staffUser.username,
            currentUserId,
            currentUsername,
            numStartingCash,
            numStartingCash,
            numStartingCash,
            numStartingCash,
            Number(bills_1000) || 0,
            Number(bills_500) || 0,
            Number(bills_200) || 0,
            Number(bills_100) || 0,
            Number(bills_50) || 0,
            Number(bills_20) || 0,
            Number(coins_10) || 0,
            Number(coins_5) || 0,
            Number(coins_1) || 0,
            notes ? notes.trim() : `Opening Cash Float entered by ${currentUsername}`
        ]);

        const newShiftId = result.insertId;

        // Log cash movement
        await logCashMovement(db, {
            cashFloatId: newShiftId,
            staffId: targetStaffId,
            staffUsername: staffUser.username,
            movementType: 'OPEN_SHIFT',
            amount: numStartingCash,
            balanceBefore: 0.00,
            balanceAfter: numStartingCash,
            referenceId: shiftCode,
            notes: `Shift opened with starting cash fund: ₱${numStartingCash.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
        });

        const [newShiftRows] = await db.query('SELECT * FROM cash_floats WHERE id = ?', [newShiftId]);

        return res.status(201).json({
            success: true,
            message: `Shift ${shiftCode} opened successfully! Starting fund ₱${numStartingCash.toLocaleString('en-US', { minimumFractionDigits: 2 })} loaded in cash drawer.`,
            shift: newShiftRows[0]
        });
    } catch (err) {
        console.error('Error opening shift:', err);
        return res.status(500).json({ message: 'Failed to open shift.' });
    }
};

/**
 * GET /api/cash-float/active-shift
 * Active Shift Tracker: Silently tracks cash sales in, GCash sales in, cash refunds out, and petty cash expenses out
 */
exports.getActiveShift = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        await closePastDayActiveFloats();
        const currentUserId = req.user.id;
        const isCallerAdmin = (req.user?.role || '').toLowerCase() === 'admin';
        const { staff_id } = req.query;
        // Strict per-staff privacy: non-admin staff can NEVER view another staff member's shift
        const targetStaffId = (isCallerAdmin && staff_id) ? Number(staff_id) : currentUserId;

        const [shifts] = await db.query(`
            SELECT 
                cf.*,
                COALESCE(cf.shift_code, CONCAT('SHIFT-', LPAD(cf.id, 3, '0'))) AS shift_code,
                COALESCE(NULLIF(cf.starting_cash, 0), cf.total_amount, 0) AS starting_cash,
                COALESCE(cf.current_cash_balance, cf.starting_cash, cf.total_amount, 0) AS current_cash_balance,
                ${LIVE_OR_IMMUTABLE_EXPECTED_SQL} AS expected_cash,
                ${IMMUTABLE_OR_LEGACY_VARIANCE_SQL} AS shortage_overage,
                COALESCE(cf.gcash_sales, 0) AS gcash_sales,
                COALESCE(cf.cash_drops, 0) AS cash_drops,
                COALESCE(cf.petty_cash_expenses, 0) AS petty_cash_expenses,
                u.full_name AS staff_full_name,
                u.role AS staff_role
            FROM cash_floats cf
            LEFT JOIN users u ON cf.staff_id = u.id
            WHERE cf.staff_id = ? AND cf.status = 'ACTIVE'
            ORDER BY cf.assigned_at DESC LIMIT 1
        `, [targetStaffId]);

        const [pendingShifts] = await db.query(`
            SELECT 
                cf.*,
                COALESCE(cf.shift_code, CONCAT('SHIFT-', LPAD(cf.id, 3, '0'))) AS shift_code,
                COALESCE(NULLIF(cf.starting_cash, 0), cf.total_amount, 0) AS starting_cash,
                COALESCE(cf.current_cash_balance, cf.starting_cash, cf.total_amount, 0) AS current_cash_balance,
                ${LIVE_OR_IMMUTABLE_EXPECTED_SQL} AS expected_cash,
                ${IMMUTABLE_OR_LEGACY_VARIANCE_SQL} AS shortage_overage,
                COALESCE(cf.gcash_sales, 0) AS gcash_sales,
                COALESCE(cf.cash_drops, 0) AS cash_drops,
                COALESCE(cf.petty_cash_expenses, 0) AS petty_cash_expenses,
                u.full_name AS staff_full_name,
                u.role AS staff_role
            FROM cash_floats cf
            LEFT JOIN users u ON cf.staff_id = u.id
            WHERE cf.staff_id = ? AND cf.status = 'PENDING_REMIT'
            ORDER BY cf.assigned_at DESC LIMIT 1
        `, [targetStaffId]);

        let pendingRemitShift = null;
        if (pendingShifts.length > 0) {
            const pShift = pendingShifts[0];
            const [pMovements] = await db.query(`
                SELECT * FROM cash_movements
                WHERE cash_float_id = ?
                ORDER BY created_at DESC LIMIT 20
            `, [pShift.id]);
            pendingRemitShift = {
                ...pShift,
                movements: pMovements
            };
        }

        if (shifts.length === 0) {
            return res.json({
                activeShift: null,
                pendingRemitShift,
                message: pendingRemitShift
                    ? 'Preliminary remit submitted. Register is locked awaiting Admin sign-off or reopen.'
                    : 'No active shift open. Register is currently closed.'
            });
        }

        const shift = shifts[0];

        // Fetch recent movements during this shift (cash sales, cash drops, petty cash, refunds)
        const [movements] = await db.query(`
            SELECT * FROM cash_movements
            WHERE cash_float_id = ?
            ORDER BY created_at DESC LIMIT 30
        `, [shift.id]);

        return res.json({
            activeShift: {
                ...shift,
                movements
            },
            pendingRemitShift
        });
    } catch (err) {
        console.error('Error fetching active shift tracker:', err);
        return res.status(500).json({ message: 'Failed to retrieve active shift tracker.' });
    }
};

/**
 * POST /api/cash-float/petty-cash
 * Record Petty Cash Expense Out from drawer
 */
exports.recordPettyCashExpense = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        const staffId = req.user.id;
        const staffUsername = req.user.username;
        const isAdmin = (req.user?.role || '').toLowerCase() === 'admin';
        const { amount, category, reason, shift_id } = req.body;

        const expenseAmount = Math.round(Number(amount) * 100) / 100;
        if (!Number.isFinite(expenseAmount) || expenseAmount <= 0) {
            return res.status(400).json({ message: 'Please enter a valid expense amount greater than ₱0.00.' });
        }
        if (!reason || !reason.trim()) {
            return res.status(400).json({ message: 'Please specify a reason or store item for this petty cash expense.' });
        }

        let floatQuery = "SELECT * FROM cash_floats WHERE status = 'ACTIVE'";
        const floatParams = [];
        if (shift_id) {
            floatQuery += ' AND (id = ? OR staff_id = ?) ORDER BY (id = ?) DESC, assigned_at DESC, id DESC LIMIT 1 FOR UPDATE';
            floatParams.push(shift_id, shift_id, shift_id);
        } else {
            if (!isAdmin) {
                floatQuery += ' AND staff_id = ?';
                floatParams.push(staffId);
            }
            floatQuery += ' ORDER BY assigned_at DESC, id DESC LIMIT 1 FOR UPDATE';
        }

        const [activeFloats] = await db.query(floatQuery, floatParams);

        if (activeFloats.length === 0) {
            return res.status(400).json({ message: 'No active shift found. Cannot record petty cash expense from a closed register.' });
        }

        const activeFloat = activeFloats[0];
        if (!isAdmin && Number(activeFloat.staff_id) !== Number(staffId)) {
            return res.status(403).json({ message: 'You can only record petty cash expenses on your own active shift.' });
        }
        const prevBal = Number(activeFloat.current_cash_balance || 0);

        if (expenseAmount > prevBal) {
            return res.status(400).json({
                message: `Insufficient cash in drawer! Current balance is ₱${prevBal.toFixed(2)}, cannot take out ₱${expenseAmount.toFixed(2)}.`
            });
        }

        const newBal = Math.round((prevBal - expenseAmount) * 100) / 100;
        const nextPettyExpenses = Math.round((Number(activeFloat.petty_cash_expenses || 0) + expenseAmount) * 100) / 100;
        const newExpected = computeFormulaExpectedCash({ ...activeFloat, petty_cash_expenses: nextPettyExpenses });

        await db.query(`
            UPDATE cash_floats SET
                current_cash_balance = ?,
                expected_cash = ?,
                petty_cash_expenses = ?
            WHERE id = ?
        `, [newBal, newExpected, nextPettyExpenses, activeFloat.id]);

        const fullNotes = `[${category || 'Store Expense'}] ${reason.trim()}`;

        await logCashMovement(db, {
            cashFloatId: activeFloat.id,
            staffId,
            staffUsername,
            movementType: 'PETTY_CASH_EXPENSE',
            amount: expenseAmount,
            balanceBefore: prevBal,
            balanceAfter: newBal,
            referenceId: `EXP-${activeFloat.id}-${Date.now().toString().slice(-4)}`,
            notes: fullNotes
        });

        // Also mirror into store_operating_expenses (non-blocking) so Admin Reports & Cash Flow reflect drawer expenses
        try {
            const phtDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
            await db.query(`
                INSERT INTO store_operating_expenses
                (expense_date, category, title, amount, payment_source, recorded_by_id, recorded_by_name, notes)
                VALUES (?, ?, ?, ?, 'cash_drawer', ?, ?, ?)
            `, [
                phtDate,
                category || 'Shop Maintenance',
                reason.trim().slice(0, 150),
                expenseAmount,
                staffId,
                staffUsername,
                `Drawer Petty Cash (${activeFloat.shift_code || `SHIFT-${activeFloat.id}`})`
            ]);
        } catch (opexErr) {
            console.warn('[recordPettyCashExpense] Mirror to store_operating_expenses notice:', opexErr.message);
        }

        return res.json({
            success: true,
            message: `Petty cash expense of ₱${expenseAmount.toFixed(2)} recorded. Drawer cash adjusted to ₱${newBal.toFixed(2)}.`,
            newBalance: newBal
        });
    } catch (err) {
        console.error('Error recording petty cash expense:', err);
        return res.status(500).json({ message: 'Failed to record petty cash expense.' });
    }
};

/**
 * POST /api/cash-float/close-shift
 * Close Shift (Blind Cash Count): Cashier counts bills and coins in drawer. System calculates variance against expected cash.
 */
exports.closeShiftBlindCount = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        const staffId = req.user.id;
        const staffUsername = req.user.username;
        const isAdmin = (req.user.role || '').toLowerCase() === 'admin';

        const {
            shift_id,
            actual_cash,
            notes,
            bills_1000 = 0,
            bills_500 = 0,
            bills_200 = 0,
            bills_100 = 0,
            bills_50 = 0,
            bills_20 = 0,
            coins_10 = 0,
            coins_5 = 0,
            coins_1 = 0
        } = req.body;

        let query = "SELECT * FROM cash_floats WHERE (status = 'ACTIVE' OR status = 'PENDING_REMIT')";
        const params = [];

        if (shift_id) {
            query += ' AND (id = ? OR staff_id = ?) ORDER BY (id = ?) DESC, assigned_at DESC, id DESC LIMIT 1 FOR UPDATE';
            params.push(shift_id, shift_id, shift_id);
        } else {
            query += ' AND staff_id = ? ORDER BY assigned_at DESC, id DESC LIMIT 1 FOR UPDATE';
            params.push(staffId);
        }

        let [records] = await db.query(query, params);
        if (records.length === 0) {
            const lookupId = shift_id || staffId;
            const [fallback] = await db.query(
                'SELECT * FROM cash_floats WHERE (id = ? OR staff_id = ?) ORDER BY (id = ?) DESC, assigned_at DESC, id DESC LIMIT 1',
                [lookupId, lookupId, lookupId]
            );
            if (fallback.length === 0) {
                return res.status(404).json({ message: 'No shift found to close.' });
            }
            records = fallback;
        }

        const currentShift = records[0];

        if (!isAdmin) {
            if (Number(currentShift.staff_id) !== Number(staffId)) {
                return res.status(403).json({ message: 'You can only remit your own active shift.' });
            }
            if (currentShift.status === 'PENDING_REMIT') {
                return res.status(400).json({ message: 'Remit already submitted and awaiting Admin sign-off. Request Admin to reopen if a customer arrived.' });
            }
            if (currentShift.status !== 'ACTIVE') {
                return res.status(400).json({ message: 'This shift is already closed.' });
            }
        }

        // Calculate denomination count if provided
        const denomTotal = (Number(bills_1000) * 1000) +
                           (Number(bills_500) * 500) +
                           (Number(bills_200) * 200) +
                           (Number(bills_100) * 100) +
                           (Number(bills_50) * 50) +
                           (Number(bills_20) * 20) +
                           (Number(coins_10) * 10) +
                           (Number(coins_5) * 5) +
                           (Number(coins_1) * 1);

        const rawActual = actual_cash !== undefined && actual_cash !== '' && actual_cash !== null
            ? actual_cash
            : denomTotal;

        const numActualCash = Math.round(Number(rawActual) * 100) / 100;
        if (!Number.isFinite(numActualCash) || numActualCash < 0) {
            return res.status(400).json({ message: 'Please enter a valid actual counted cash amount.' });
        }

        // Formula: Expected Drawer Cash = Opening Float + Cash Sales - Cash Refunds - Cash Expenses - Cash Drops
        const openingFloat = Number(currentShift.starting_cash || currentShift.total_amount || 0);
        const cashSales = Number(currentShift.cash_sales || 0);
        const cashRefunds = Number(currentShift.cash_refunds || 0);
        const pettyExpenses = Number(currentShift.petty_cash_expenses || 0);
        const cashDrops = Number(currentShift.cash_drops || 0);

        const expectedDrawerCash = Math.round((openingFloat + cashSales - cashRefunds - pettyExpenses - cashDrops) * 100) / 100;
        const variance = Math.round((numActualCash - expectedDrawerCash) * 100) / 100;

        let varianceBadge = 'BALANCED';
        if (variance < 0) varianceBadge = 'SHORTAGE';
        else if (variance > 0) varianceBadge = 'OVERAGE';

        const closingNotes = notes ? notes.trim() : `Shift closed by ${staffUsername}. Variance: ₱${variance.toFixed(2)}`;

        // Ensure status column allows VARCHAR(30) so PENDING_REMIT / COMPLETED never throw ER_DATA_TRUNCATED
        try {
            await db.query(`ALTER TABLE cash_floats MODIFY COLUMN status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'`);
        } catch (e) {}

        // Ensure all required columns exist on cash_floats table
        const [cfCloseCols] = await db.query('SHOW COLUMNS FROM cash_floats');
        const cfCloseColNames = cfCloseCols.map(c => c.Field);
        const missingCloseCols = [
            { col: 'blind_count_entered', def: 'DECIMAL(12,2) NULL' },
            { col: 'cash_drops', def: 'DECIMAL(12,2) NOT NULL DEFAULT 0.00' },
            { col: 'actual_cash', def: 'DECIMAL(12,2) NULL' },
            { col: 'expected_cash', def: 'DECIMAL(12,2) NOT NULL DEFAULT 0.00' },
            { col: 'shortage_overage', def: 'DECIMAL(12,2) NULL' },
            { col: 'admin_signed_off', def: 'TINYINT(1) DEFAULT 0' },
            { col: 'signed_off_by_id', def: 'INT NULL' },
            { col: 'signed_off_by_name', def: 'VARCHAR(100) NULL' },
            { col: 'signed_off_at', def: 'DATETIME NULL' },
            { col: 'completed_at', def: 'DATETIME NULL' },
            { col: 'returned_at', def: 'DATETIME NULL' },
            { col: 'reconciliation_notes', def: 'TEXT NULL' },
            { col: 'returned_notes', def: 'TEXT NULL' },
            { col: 'returned_by_id', def: 'INT NULL' },
            { col: 'returned_by_username', def: 'VARCHAR(50) NULL' },
            { col: 'bills_1000', def: 'INT DEFAULT 0' },
            { col: 'bills_500', def: 'INT DEFAULT 0' },
            { col: 'bills_200', def: 'INT DEFAULT 0' },
            { col: 'bills_100', def: 'INT DEFAULT 0' },
            { col: 'bills_50', def: 'INT DEFAULT 0' },
            { col: 'bills_20', def: 'INT DEFAULT 0' },
            { col: 'coins_10', def: 'INT DEFAULT 0' },
            { col: 'coins_5', def: 'INT DEFAULT 0' },
            { col: 'coins_1', def: 'INT DEFAULT 0' },
            { col: 'reopen_requested_at', def: 'DATETIME NULL' },
            { col: 'reopen_reason', def: 'VARCHAR(255) NULL' }
        ];
        for (const item of missingCloseCols) {
            if (!cfCloseColNames.includes(item.col)) {
                try {
                    await db.query(`ALTER TABLE cash_floats ADD COLUMN ${item.col} ${item.def}`);
                    cfCloseColNames.push(item.col);
                } catch (colErr) {
                    console.warn(`[closeShift] Check/Add cash_floats.${item.col} notice:`, colErr.message);
                }
            }
        }

        const newShiftStatus = isAdmin ? 'COMPLETED' : 'PENDING_REMIT';
        const signedOffAtSql = isAdmin ? 'NOW()' : 'NULL';

        await db.query(`
            UPDATE cash_floats SET
                actual_cash = ?,
                blind_count_entered = ?,
                expected_cash = ?,
                shortage_overage = ?,
                bills_1000 = ?,
                bills_500 = ?,
                bills_200 = ?,
                bills_100 = ?,
                bills_50 = ?,
                bills_20 = ?,
                coins_10 = ?,
                coins_5 = ?,
                coins_1 = ?,
                status = ?,
                admin_signed_off = ?,
                signed_off_by_id = ?,
                signed_off_by_name = ?,
                signed_off_at = ${signedOffAtSql},
                completed_at = NOW(),
                returned_at = NOW(),
                reconciliation_notes = ?,
                returned_notes = ?
            WHERE id = ?
        `, [
            numActualCash,
            numActualCash,
            expectedDrawerCash,
            variance,
            Number(bills_1000) || 0,
            Number(bills_500) || 0,
            Number(bills_200) || 0,
            Number(bills_100) || 0,
            Number(bills_50) || 0,
            Number(bills_20) || 0,
            Number(coins_10) || 0,
            Number(coins_5) || 0,
            Number(coins_1) || 0,
            newShiftStatus,
            isAdmin ? 1 : 0,
            isAdmin ? staffId : null,
            isAdmin ? staffUsername : null,
            closingNotes,
            closingNotes,
            currentShift.id
        ]);

        // Log close shift movement
        await logCashMovement(db, {
            cashFloatId: currentShift.id,
            staffId: currentShift.staff_id,
            staffUsername: currentShift.staff_username,
            movementType: isAdmin ? 'ADMIN_FORCE_TIME_OUT' : 'CLOSE_SHIFT_BLIND_COUNT',
            amount: numActualCash,
            balanceBefore: currentShift.current_cash_balance,
            balanceAfter: 0.00,
            referenceId: currentShift.shift_code || `SHIFT-${currentShift.id}`,
            notes: `Shift closed (${newShiftStatus}). Counted: ₱${numActualCash.toFixed(2)}, Expected: ₱${expectedDrawerCash.toFixed(2)}, Variance: ₱${variance.toFixed(2)} (${varianceBadge})`
        });

        const [updatedRows] = await db.query('SELECT * FROM cash_floats WHERE id = ?', [currentShift.id]);

        // Update staff login status when closed by Admin
        if (isAdmin && currentShift.staff_id) {
            try {
                await db.query('UPDATE users SET is_logged_in = 0 WHERE id = ?', [currentShift.staff_id]);
            } catch (e) {
                console.warn('[closeShiftBlindCount] Session update notice:', e.message);
            }
        }

        // When cashier submits preliminary count, notify Store Owner/Admin Gmail immediately
        if (!isAdmin) {
            (async () => {
                try {
                    const [admins] = await db.query(
                        "SELECT email FROM users WHERE LOWER(role) = 'admin' AND email IS NOT NULL AND email != '' ORDER BY id ASC LIMIT 1"
                    );
                    const adminEmail = admins[0]?.email || process.env.SMTP_USER || 'jlinmotorparts.noreply@gmail.com';

                    const [shiftGcashTxs] = await db.query(`
                        SELECT receipt_no, order_number, COALESCE(gcash_amount, total_amount) as amount,
                               COALESCE(gcash_ref_no, payment_reference) as gcash_reference, sale_date
                        FROM sales
                        WHERE (user_id = ? OR cashier_id = ?)
                          AND sale_date >= ?
                          AND (payment_method LIKE '%GCash%' OR payment_method LIKE '%Split%' OR gcash_ref_no IS NOT NULL)
                        ORDER BY sale_date DESC LIMIT 30
                    `, [currentShift.staff_id, currentShift.staff_id, currentShift.assigned_at]);

                    await mailer.sendShiftClosingSubmittedEmail({
                        to: adminEmail,
                        cashierName: currentShift.staff_username,
                        shiftCode: currentShift.shift_code || `SHIFT-${currentShift.id}`,
                        actualCash: numActualCash,
                        expectedCash: expectedDrawerCash,
                        variance,
                        varianceBadge,
                        openingFloat,
                        cashSales,
                        gcashSales: Number(currentShift.gcash_sales || 0),
                        notes: closingNotes,
                        gcashTransactions: shiftGcashTxs
                    });
                    console.log(`[Shift Remittance] Dispatched closing notification email to Admin ${adminEmail}`);
                } catch (emailErr) {
                    console.warn('[Shift Remittance] Email notification notice:', emailErr.message);
                }
            })();
        }

        return res.json({
            success: true,
            message: isAdmin 
                ? `Shift closed & verified by Admin. Expected: ₱${expectedDrawerCash.toFixed(2)}, Counted: ₱${numActualCash.toFixed(2)}. Variance: ${variance === 0 ? 'Exact Match (₱0.00)' : (variance < 0 ? `Shortage of ₱${Math.abs(variance).toFixed(2)}` : `Overage of +₱${variance.toFixed(2)}`)}.`
                : `Shift successfully closed! Remittance of ₱${numActualCash.toFixed(2)} submitted for Admin physical verification.`,
            reconciliation: {
                shiftCode: currentShift.shift_code || `SHIFT-${currentShift.id}`,
                openingFloat,
                cashSales,
                gcashSales: Number(currentShift.gcash_sales || 0),
                cashRefunds,
                cashDrops,
                pettyCashExpenses: pettyExpenses,
                expectedDrawerCash,
                actualCountedCash: numActualCash,
                variance,
                varianceBadge,
                adminSignedOff: isAdmin,
                status: newShiftStatus
            },
            shift: updatedRows[0]
        });
    } catch (err) {
        console.error('Error closing shift:', err);
        return res.status(500).json({ message: 'Failed to close shift: ' + (err.message || 'Internal error'), error: err.message });
    }
};

/**
 * POST /api/cash-float/:id/sign-off
 * Admin Sign-Off on closed / pending remittance shift
 */
exports.adminSignOff = async (req, res) => {
    try {
        const adminId = req.user.id;
        const adminUsername = req.user.username;
        const shiftId = req.params.id;
        const { notes, verified_actual_cash } = req.body;

        const [records] = await db.query(
            "SELECT * FROM cash_floats WHERE (id = ? OR staff_id = ?) ORDER BY (id = ?) DESC, (status = 'PENDING_REMIT') DESC, assigned_at DESC, id DESC LIMIT 1",
            [shiftId, shiftId, shiftId]
        );
        if (records.length === 0) {
            return res.status(404).json({ message: 'Shift record not found.' });
        }

        const shift = records[0];
        if (shift.status === 'COMPLETED' && Number(shift.admin_signed_off) === 1) {
            return res.status(400).json({ message: `Shift ${shift.shift_code || shift.id} is already signed off.` });
        }

        const expectedCash = computeExpectedDrawerCash(shift);
        const numVerifiedCash = (verified_actual_cash !== undefined && verified_actual_cash !== null && verified_actual_cash !== '')
            ? Number(verified_actual_cash)
            : Number(shift.actual_cash || shift.blind_count_entered || expectedCash || 0);

        const finalVariance = Math.round((numVerifiedCash - expectedCash) * 100) / 100;

        await db.query(`
            UPDATE cash_floats SET
                expected_cash = COALESCE(NULLIF(expected_cash, 0), ?),
                actual_cash = ?,
                shortage_overage = ?,
                status = 'COMPLETED',
                admin_signed_off = 1,
                signed_off_by_id = ?,
                signed_off_by_name = ?,
                signed_off_at = NOW(),
                completed_at = COALESCE(completed_at, NOW()),
                returned_at = COALESCE(returned_at, NOW()),
                returned_notes = CONCAT(COALESCE(returned_notes, ''), ' | Admin Sign-Off: ', ?)
            WHERE id = ?
        `, [expectedCash, numVerifiedCash, finalVariance, adminId, adminUsername, notes || 'Verified and signed off by Admin', shift.id]);

        // Update staff login status upon Admin sign-off
        if (shift.staff_id) {
            try {
                await db.query('UPDATE users SET is_logged_in = 0 WHERE id = ?', [shift.staff_id]);
            } catch (e) {
                console.warn('[adminSignOff] Session update notice:', e.message);
            }
        }

        return res.json({
            success: true,
            message: `Shift ${shift.shift_code || shift.id} officially signed off and completed by Admin (${adminUsername}). Verified Cash: ₱${numVerifiedCash.toFixed(2)}.`
        });
    } catch (err) {
        console.error('Error signing off shift:', err);
        return res.status(500).json({ message: 'Failed to sign off shift.' });
    }
};

/**
 * POST /api/cash-float/sign-off-pending
 * Signs off on the current pending remittance shift directly (e.g. from the top summary card)
 */
exports.signOffPendingShift = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        const adminId = req.user.id;
        const adminUsername = req.user.username;
        const { notes, verified_actual_cash } = req.body || {};

        const [records] = await db.query(
            "SELECT * FROM cash_floats WHERE status = 'PENDING_REMIT' OR (status = 'COMPLETED' AND admin_signed_off = 0) ORDER BY (status = 'PENDING_REMIT') DESC, assigned_at DESC, id DESC LIMIT 1"
        );
        if (records.length === 0) {
            return res.status(404).json({ message: 'No pending remittance shifts waiting for sign-off.' });
        }

        const shift = records[0];
        const expectedCash = computeExpectedDrawerCash(shift);
        const numVerifiedCash = (verified_actual_cash !== undefined && verified_actual_cash !== null && verified_actual_cash !== '')
            ? Number(verified_actual_cash)
            : Number(shift.actual_cash || shift.blind_count_entered || expectedCash || 0);

        const finalVariance = Math.round((numVerifiedCash - expectedCash) * 100) / 100;

        await db.query(`
            UPDATE cash_floats SET
                expected_cash = COALESCE(NULLIF(expected_cash, 0), ?),
                actual_cash = ?,
                shortage_overage = ?,
                status = 'COMPLETED',
                admin_signed_off = 1,
                signed_off_by_id = ?,
                signed_off_by_name = ?,
                signed_off_at = NOW(),
                completed_at = COALESCE(completed_at, NOW()),
                returned_at = COALESCE(returned_at, NOW()),
                returned_notes = CONCAT(COALESCE(returned_notes, ''), ' | Admin Sign-Off: ', ?)
            WHERE id = ?
        `, [expectedCash, numVerifiedCash, finalVariance, adminId, adminUsername, notes || 'Verified and signed off by Admin', shift.id]);

        if (shift.staff_id) {
            try {
                await db.query('UPDATE users SET is_logged_in = 0 WHERE id = ?', [shift.staff_id]);
            } catch (e) {}
        }

        return res.json({
            success: true,
            message: `Shift ${shift.shift_code || shift.id} (@${shift.staff_username}) officially signed off and completed. Drawer is now available.`
        });
    } catch (err) {
        console.error('Error in signOffPendingShift:', err);
        return res.status(500).json({ message: 'Failed to sign off pending shift.' });
    }
};

/**
 * POST /api/cash-float/:id/cancel
 * Allows Admin to cleanly cancel/void a shift opened by mistake ONLY if 0 sales were processed.
 * If sales exist, cancellation is blocked with instructions to use Force Time-Out instead.
 */
exports.cancelShift = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        const shiftId = req.params.id;
        const [records] = await db.query('SELECT * FROM cash_floats WHERE (id = ? OR staff_id = ?) ORDER BY (id = ?) DESC, assigned_at DESC, id DESC LIMIT 1', [shiftId, shiftId, shiftId]);
        if (records.length === 0) {
            return res.status(404).json({ message: 'Shift not found.' });
        }
        const shift = records[0];

        // Check if any sales were tied to this shift
        let salesInDb = 0;
        try {
            const [salesCheck] = await db.query('SELECT COUNT(*) as count FROM sales WHERE shift_id = ?', [shift.id]);
            salesInDb = Number(salesCheck[0]?.count || 0);
        } catch (sErr) {}

        const shiftSalesCount = Number(shift.sales_count || 0);

        if (salesInDb > 0 || shiftSalesCount > 0) {
            return res.status(400).json({
                message: `Cannot cancel shift ${shift.shift_code || shift.id} because ${salesInDb || shiftSalesCount} sales transaction(s) have already been processed under it. Use "Force Time-Out & Count" instead to preserve sales records.`
            });
        }

        // Clean up movements and shift record
        await db.query('DELETE FROM cash_movements WHERE cash_float_id = ?', [shift.id]);
        await db.query('DELETE FROM cash_floats WHERE id = ?', [shift.id]);

        // Update staff login status upon shift cancellation
        if (shift.staff_id) {
            try {
                await db.query('UPDATE users SET is_logged_in = 0 WHERE id = ?', [shift.staff_id]);
            } catch (e) {
                console.warn('[cancelShift] Session update notice:', e.message);
            }
        }

        return res.json({
            success: true,
            message: `Shift ${shift.shift_code || shift.id} for @${shift.staff_username} was successfully canceled. Staff is now Off-Shift.`
        });
    } catch (err) {
        console.error('Error cancelling shift:', err);
        return res.status(500).json({ message: 'Failed to cancel shift.' });
    }
};

/**
 * POST /api/cash-float/:id/reopen
 * Allows Admin to undo an accidental shift close (e.g. while in PENDING_REMIT or closed prematurely),
 * restoring status = 'ACTIVE' and clearing completion times so staff can resume punching sales.
 */
exports.reopenShift = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        const shiftId = req.params.id;
        const [records] = await db.query('SELECT * FROM cash_floats WHERE (id = ? OR staff_id = ?) ORDER BY (id = ?) DESC, assigned_at DESC, id DESC LIMIT 1', [shiftId, shiftId, shiftId]);
        if (records.length === 0) {
            return res.status(404).json({ message: 'Shift not found.' });
        }
        const shift = records[0];

        const restoredExpectedCash = computeFormulaExpectedCash(shift);

        await db.query(`
            UPDATE cash_floats SET
                status = 'ACTIVE',
                expected_cash = ?,
                completed_at = NULL,
                returned_at = NULL,
                actual_cash = NULL,
                blind_count_entered = NULL,
                shortage_overage = NULL,
                admin_signed_off = 0,
                reopen_requested_at = NULL,
                reopen_reason = NULL,
                reconciliation_notes = CONCAT(COALESCE(reconciliation_notes, ''), ' | Reopened by Admin')
            WHERE id = ?
        `, [restoredExpectedCash, shift.id]);

        return res.json({
            success: true,
            message: `Shift ${shift.shift_code || shift.id} for @${shift.staff_username} has been reopened! Staff can now continue selling.`
        });
    } catch (err) {
        console.error('Error reopening shift:', err);
        return res.status(500).json({ message: 'Failed to reopen shift.' });
    }
};

/**
 * POST /api/cash-float/:id/request-reopen
 * Allows the owning staff/cashier whose shift is in PENDING_REMIT to request Admin
 * to unlock/reopen their register when a walk-in customer arrives after remit.
 * Does NOT reopen the shift or unlock POS until Admin approves.
 */
exports.requestReopenShift = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        const shiftId = req.params.id;
        const currentUserId = req.user.id;
        const reason = (req.body?.reason || '').trim() || 'Walk-in customer arrived after remit';

        const [records] = await db.query('SELECT * FROM cash_floats WHERE id = ? LIMIT 1', [shiftId]);
        if (records.length === 0) {
            return res.status(404).json({ message: 'Shift not found.' });
        }

        const shift = records[0];
        if (Number(shift.staff_id) !== Number(currentUserId)) {
            return res.status(403).json({ message: 'You can only request a reopen for your own remitted shift.' });
        }
        if (shift.status !== 'PENDING_REMIT' || shift.admin_signed_off) {
            return res.status(400).json({
                message: shift.status === 'ACTIVE'
                    ? 'Your shift is already active.'
                    : 'This shift has already been signed off by Admin and cannot be reopened.'
            });
        }

        await db.query(
            'UPDATE cash_floats SET reopen_requested_at = NOW(), reopen_reason = ? WHERE id = ?',
            [reason.slice(0, 250), shift.id]
        );

        return res.json({
            success: true,
            message: 'Reopen request sent to Admin. Please wait for Admin to unlock your register.'
        });
    } catch (err) {
        console.error('Error requesting shift reopen:', err);
        return res.status(500).json({ message: 'Failed to submit reopen request.' });
    }
};

/**
 * POST /api/cash-float/:id/cash-drop
 * Deducts mid-day cash remittance from expected drawer balance before closing count.
 */
exports.logCashDrop = async (req, res) => {
    try {
        await ensureCashFloatsTableExists();
        const shiftId = req.params.id;
        const isCallerAdmin = (req.user?.role || '').toLowerCase() === 'admin';
        const { amount, notes } = req.body;
        const dropAmount = Number(amount);

        if (!dropAmount || dropAmount <= 0) {
            return res.status(400).json({ message: 'Please enter a valid cash drop amount.' });
        }

        const [records] = await db.query(
            "SELECT * FROM cash_floats WHERE (id = ? OR staff_id = ?) AND (status = 'ACTIVE' OR status = 'PENDING_REMIT') ORDER BY (id = ?) DESC, assigned_at DESC, id DESC LIMIT 1 FOR UPDATE",
            [shiftId, shiftId, shiftId]
        );
        if (records.length === 0) {
            return res.status(404).json({ message: 'Active shift not found.' });
        }
        const shift = records[0];

        if (!isCallerAdmin) {
            if (Number(shift.staff_id) !== Number(req.user.id)) {
                return res.status(403).json({ message: 'You can only log a mid-shift remit on your own active shift.' });
            }
            if (shift.status !== 'ACTIVE') {
                return res.status(400).json({ message: 'Shift is already remitted. Request Admin to reopen before doing any drawer transaction.' });
            }
        }
        const currentBalance = Number(shift.current_cash_balance || shift.starting_cash || 0);

        if (dropAmount > currentBalance) {
            return res.status(400).json({
                message: `Drop amount (₱${dropAmount.toFixed(2)}) exceeds current drawer cash (₱${currentBalance.toFixed(2)}).`
            });
        }

        const newBalance = Math.round((currentBalance - dropAmount) * 100) / 100;
        const newDrops = Math.round((Number(shift.cash_drops || 0) + dropAmount) * 100) / 100;
        const newExpected = computeFormulaExpectedCash({ ...shift, cash_drops: newDrops });

        await db.query(`
            UPDATE cash_floats SET
                current_cash_balance = ?,
                expected_cash = ?,
                cash_drops = ?,
                notes = CONCAT(COALESCE(notes, ''), ' | Cash Drop: -₱', ?, ' (', ?, ')')
            WHERE id = ?
        `, [newBalance, newExpected, newDrops, dropAmount.toFixed(2), notes || 'Mid-shift safe remittance', shift.id]);

        await logCashMovement(db, {
            cashFloatId: shift.id,
            staffId: req.user.id,
            staffUsername: req.user.username,
            movementType: 'CASH_DROP',
            amount: dropAmount,
            balanceBefore: currentBalance,
            balanceAfter: newBalance,
            referenceId: shift.shift_code,
            notes: notes ? `Cash drop: ${notes}` : `Mid-day remittance to Admin`
        });

        return res.json({
            success: true,
            message: `₱${dropAmount.toFixed(2)} cash drop logged successfully. Remaining drawer cash: ₱${newBalance.toFixed(2)}`,
            new_balance: newBalance,
            cash_drops: newDrops
        });
    } catch (err) {
        console.error('Error logging cash drop:', err);
        return res.status(500).json({ message: 'Failed to log cash drop.' });
    }
};

