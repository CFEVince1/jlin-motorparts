const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const customerController = require('../controllers/customerController');
const { authenticateToken } = require('../middleware/auth');
const roleMiddleware = require('../middleware/roleMiddleware');

const adminOnly = roleMiddleware(['admin']);
const warrantyPinLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    skip: (req) => !req.body?.admin_pin || (req.user?.role || '').toLowerCase() === 'admin',
    message: { message: 'Too many Admin PIN attempts. Please try again after 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
});

router.use(authenticateToken);

// Customer list & directory
router.get('/', customerController.getCustomers);
router.post('/', customerController.createCustomer);
router.get('/:id/history', customerController.getCustomerPurchaseHistory);
router.get('/:id', customerController.getCustomerById);
router.put('/:id', customerController.updateCustomer);
router.delete('/:id', adminOnly, customerController.deleteCustomer);

// Receipt lookup & warranty processing
router.get('/receipt/lookup/:receiptNo', customerController.lookupReceipt);
router.post('/warranty-return', warrantyPinLimiter, customerController.processWarrantyReturn);

module.exports = router;
