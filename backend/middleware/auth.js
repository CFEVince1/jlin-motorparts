const SENSITIVE_COST_KEYS = new Set([
    'cost_price',
    'cost',
    'unit_cost',
    'total_cost',
    'cogs',
    'active_cogs',
    'gross_profit',
    'net_profit',
    'profit',
    'markup_percentage',
    'shop_return_losses',
    'true_net_profit',
    'inventory_value_cost',
]);

function stripCostPrice(data) {
    if (data === null || data === undefined) return data;
    if (typeof data !== 'object') return data;
    if (data instanceof Date) return data;
    if (Array.isArray(data)) {
        return data.map(stripCostPrice);
    }
    const clean = {};
    for (const [key, value] of Object.entries(data)) {
        if (SENSITIVE_COST_KEYS.has(key)) {
            continue;
        }
        clean[key] = stripCostPrice(value);
    }
    return clean;
}

const jwt = require('jsonwebtoken');
const db = require('../config/db');

/**
 * Authentication Middleware with Session Revocation Verification
 * - Verifies token validity and signature
 * - Enforces tokenVersion in payload
 * - Rejects tokens where tokenVersion does not match current database users.token_version
 * - Attaches sanitized user object to req.user (stripping password / password_hash)
 */
const authenticateToken = async (req, res, next) => {
    const authHeader = req.header('Authorization');
    const token = authHeader?.startsWith('Bearer ') 
        ? authHeader.slice(7) 
        : authHeader;

    if (!token) {
        return res.status(401).json({ message: 'No authentication token provided, authorization denied' });
    }

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        // Reject tokens lacking tokenVersion
        if (decoded.tokenVersion === undefined || decoded.tokenVersion === null) {
            return res.status(401).json({ 
                message: 'Invalid session token: missing tokenVersion. Please re-authenticate.' 
            });
        }

        // Fetch user from DB to verify active status and token_version match
        const [users] = await db.query(
            'SELECT id, username, role, token_version, is_active FROM users WHERE id = ?', 
            [decoded.id]
        );

        if (users.length === 0) {
            return res.status(401).json({ message: 'User account no longer exists' });
        }

        const user = users[0];
        if (user.is_active === 0 || user.is_active === false) {
            return res.status(401).json({ message: 'User account has been deactivated' });
        }

        if (decoded.jti) {
            try {
                const [revoked] = await db.query(
                    'SELECT jti FROM revoked_tokens WHERE jti = ? AND expires_at > NOW() LIMIT 1',
                    [decoded.jti]
                );
                if (revoked.length > 0) {
                    return res.status(401).json({ message: 'Session has been logged out. Please log in again.' });
                }
            } catch (err) {
                if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
            }
        }

        const currentTokenVersion = user.token_version !== undefined && user.token_version !== null 
            ? user.token_version 
            : 1;

        if (decoded.tokenVersion !== currentTokenVersion) {
            return res.status(401).json({ 
                message: 'Session revoked or invalidated due to profile/password update. Please log in again.' 
            });
        }

        // Attach sanitized user object (password is completely stripped)
        const normalizedRole = (user.role || '').toLowerCase() === 'admin' ? 'admin' : 'staff';
        req.user = {
            id: user.id,
            username: user.username,
            role: normalizedRole,
            token_version: currentTokenVersion
        };

        // Requirement (2): Strip cost_price from every API response for non-admin users
        if (normalizedRole !== 'admin') {
            const originalJson = res.json.bind(res);
            res.json = function(data) {
                return originalJson(stripCostPrice(data));
            };

            // Shift Guard: verify this staff member currently has an active shift only for cash/drawer mutations, never for generic read requests
            const path = req.originalUrl || req.path || '';
            const isDrawerMutation = req.method !== 'GET' && (
                path.includes('/sales/checkout') ||
                path.includes('/cash-float/drop') ||
                path.includes('/cash-float/expense')
            );

            if (isDrawerMutation) {
                const [activeCheck] = await db.query(
                    "SELECT id, status FROM cash_floats WHERE staff_id = ? AND status = 'ACTIVE' LIMIT 1",
                    [user.id]
                );
                if (activeCheck.length === 0) {
                    return res.status(403).json({
                        code: 'SHIFT_NOT_ACTIVE',
                        message: 'Action blocked: No active cash drawer shift assigned to you.'
                    });
                }
            }
        }

        next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ message: 'Session expired. Please log in again.' });
        }
        return res.status(401).json({ message: 'Invalid or malformed authentication token' });
    }
};

module.exports = {
    authenticateToken
};

// Also support default export
module.exports.default = authenticateToken;
