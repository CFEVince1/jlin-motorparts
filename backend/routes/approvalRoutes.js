const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const approvalController = require('../controllers/approvalController');
const authMiddleware = require('../middleware/authMiddleware');
const roleMiddleware = require('../middleware/roleMiddleware');

const adminOnly = roleMiddleware(['admin', 'Admin']);

const pinVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { success: false, message: 'Too many Admin PIN attempts. Please wait 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
});

const otpRequestLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 6,
    message: { success: false, message: 'Too many OTP requests. Please wait 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
});

const otpVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { success: false, message: 'Too many OTP verification attempts. Please wait 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// All approval routes require valid JWT authentication
router.use(authMiddleware);

// 1. Get approvals list (Admin or Cashier view)
router.get('/', approvalController.getApprovals);

// 2. Get approval stats (Pending counts by category)
router.get('/stats', approvalController.getApprovalStats);

// 3. Cashier creates approval request (Void/Refund, Discount, Price Override)
router.post('/', approvalController.createApprovalRequest);

// 4. Admin PIN / Password Instant Override
router.post('/verify-pin', pinVerifyLimiter, approvalController.verifyAdminPin);

// 4.1 Request POS Discount OTP to Admin Gmail
router.post('/discount-otp/request', otpRequestLimiter, approvalController.requestDiscountOtp);

// 4.2 Verify POS Discount OTP
router.post('/discount-otp/verify', otpVerifyLimiter, approvalController.verifyDiscountOtp);

// 5. Admin Approve request
router.post('/:id/approve', adminOnly, approvalController.approveRequest);

// 6. Admin Reject request
router.post('/:id/reject', adminOnly, approvalController.rejectRequest);

module.exports = router;
