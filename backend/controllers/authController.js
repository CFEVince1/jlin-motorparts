const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../config/db');

// Pre-computed valid 10-round bcrypt hash to ensure constant-time response for nonexistent users
// Prevents timing attacks / username enumeration
const DUMMY_HASH = '$2b$10$CL..8zpnYjIbrx/oCtVneevyK47SVcqaIfJA0B9YAr.Q1gzlzCGSC';

exports.login = async (req, res) => {
    const { username, password } = req.body || {};

    // Validate inputs upfront: missing or non-string username/password returns 400 Bad Request
    // Prevents bcrypt from throwing 'Illegal arguments' on undefined password and returning 500
    if (!username || typeof username !== 'string' || !password || typeof password !== 'string') {
        return res.status(400).json({ message: 'Username and password are required' });
    }

    const trimmedUsername = username.trim();
    if (!trimmedUsername) {
        return res.status(400).json({ message: 'Username and password are required' });
    }

    try {
        // 1. Query user by username
        const [users] = await db.query('SELECT * FROM users WHERE username = ?', [trimmedUsername]);

        if (users.length === 0) {
            // Mitigate timing attack: nonexistent username still runs bcrypt.compare with identical 10-round cost
            // Response timing is constant, preventing attacker from enumerating valid usernames
            await bcrypt.compare(password, DUMMY_HASH);
            return res.status(401).json({ message: 'Invalid credentials' });
        }

        const user = users[0];

        // Check account status
        if (user.is_active === 0 || user.is_active === false) {
            return res.status(403).json({ message: 'This staff account has been deactivated. Please contact the Store Owner/Admin.' });
        }

        // 2. Check password against real hash
        const isMatch = await bcrypt.compare(password, user.password);

        if (!isMatch) {
            return res.status(401).json({ message: 'Invalid credentials' });
        }

        const normalizedRole = (user.role || '').toLowerCase();
        const isAdmin = normalizedRole === 'admin';

        // 3. Shift-Locked Authentication Gate for Staff / Cashiers
        if (!isAdmin) {
            // Check if THIS staff member has an ACTIVE shift assigned to them
            const [myActiveShifts] = await db.query(
                "SELECT id, shift_code, staff_id, staff_username, status FROM cash_floats WHERE staff_id = ? AND status = 'ACTIVE' ORDER BY assigned_at DESC LIMIT 1",
                [user.id]
            );

            if (myActiveShifts.length === 0) {
                // Check if THIS staff member has a PENDING_REMIT shift awaiting Admin sign-off
                const [myPendingShifts] = await db.query(
                    "SELECT id, shift_code, staff_id, staff_username, status FROM cash_floats WHERE staff_id = ? AND status = 'PENDING_REMIT' ORDER BY assigned_at DESC LIMIT 1",
                    [user.id]
                );

                if (myPendingShifts.length > 0) {
                    return res.status(403).json({
                        code: 'SHIFT_AWAITING_VERIFICATION',
                        message: 'Shift Closing in Progress: Your preliminary count has been submitted and is awaiting Admin verification.'
                    });
                }

                // Check if the drawer is active for a DIFFERENT staff member
                const [otherActiveShifts] = await db.query(
                    "SELECT id, shift_code, staff_id, staff_username, status FROM cash_floats WHERE status = 'ACTIVE' AND staff_id != ? ORDER BY assigned_at DESC LIMIT 1",
                    [user.id]
                );

                if (otherActiveShifts.length > 0) {
                    return res.status(403).json({
                        code: 'DRAWER_ASSIGNED_OTHER',
                        message: `Access Denied: Cash drawer is currently assigned to @${otherActiveShifts[0].staff_username || 'another cashier'}. Please ask Admin to handover or time-in your drawer.`
                    });
                }

                // No active shift for any cashier
                return res.status(403).json({
                    code: 'NO_ACTIVE_SHIFT',
                    message: 'Login Restricted: No active shift has been opened for you by the Admin. Please ask Admin to Time-In & Assign Float.'
                });
            }
        }

        // 4. Generate JWT with tokenVersion
        if (!process.env.JWT_SECRET || !process.env.JWT_SECRET.trim()) {
            console.error('Login error: JWT_SECRET environment variable is not configured');
            return res.status(500).json({ message: 'Server configuration error: JWT_SECRET is missing' });
        }

        const tokenVersion = user.token_version !== undefined && user.token_version !== null ? user.token_version : 1;
        const payload = {
            id: user.id,
            username: user.username,
            role: isAdmin ? 'admin' : 'staff',
            tokenVersion,
            jti: crypto.randomUUID(),
        };

        const token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '1d' });

        // Update real-time login and activity timestamp
        await db.query(
            'UPDATE users SET is_logged_in = 1, last_login_at = NOW(), last_active_at = NOW() WHERE id = ?',
            [user.id]
        );

        res.json({
            token,
            user: {
                id: user.id,
                username: user.username,
                full_name: user.full_name,
                role: user.role,
                has_pin: Boolean(user.pin),
                is_active: user.is_active,
                token_version: tokenVersion
            }
        });

    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ message: 'Server error during login' });
    }
};

exports.logout = async (req, res) => {
    try {
        let userId = req.user?.id;
        let decodedToken = null;

        const authHeader = req.header('Authorization');
        const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
        if (token) {
            try {
                // Cryptographically verify signature using server secret (ignoring expiration so expiring tokens can still revoke)
                decodedToken = jwt.verify(token, process.env.JWT_SECRET, { ignoreExpiration: true });
                if (!userId && decodedToken?.id) {
                    userId = decodedToken.id;
                }
            } catch (e) {
                console.warn('[Auth Logout] Invalid token signature on logout attempt');
            }
        }

        if (decodedToken?.jti) {
            const expEpoch = Number(decodedToken.exp) || (Math.floor(Date.now() / 1000) + 86400);
            try {
                await db.query(
                    'INSERT IGNORE INTO revoked_tokens (jti, user_id, expires_at) VALUES (?, ?, FROM_UNIXTIME(?))',
                    [decodedToken.jti, userId || null, expEpoch]
                );
                await db.query('DELETE FROM revoked_tokens WHERE expires_at <= NOW()');
            } catch (_) {}
        }

        if (userId) {
            // Update logged in flag for presence tracking.
            // Do NOT increment token_version on routine logout so other independent sessions/devices are not revoked.
            await db.query('UPDATE users SET is_logged_in = 0 WHERE id = ?', [userId]);
            console.log(`[Auth] User ${userId} logged out.`);
        }

        res.json({ message: 'Logged out successfully' });
    } catch (error) {
        console.error('Logout error:', error);
        res.status(500).json({ message: 'Server error during logout' });
    }
};

exports.verify = (req, res) => {
    // Keep user's active session timestamp fresh
    if (req.user?.id) {
        db.query('UPDATE users SET last_active_at = NOW(), is_logged_in = 1 WHERE id = ?', [req.user.id]).catch(() => {});
    }
    // If this route is reached, the authMiddleware has already verified the token
    res.json({ user: { ...req.user, role: (req.user.role || '').toLowerCase() === 'admin' ? 'admin' : 'staff' }, message: 'Token is valid' });
};
