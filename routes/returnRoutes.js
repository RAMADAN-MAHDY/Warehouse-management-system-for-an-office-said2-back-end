const express = require('express');
const router = express.Router();
const { addReturn, getReturns, deleteReturn } = require('../controllers/returnController');
const protect = require('../middleware/protectMiddleware');
const tenantMiddleware = require('../middleware/tenantMiddleware');
const authorize = require('../middleware/authorize');
const { checkSubscription } = require('../middleware/subscriptionMiddleware');

// حماية على مستوى الراوتر كمان (مش بس على مستوى التركيب في server.js)
router.use(protect, tenantMiddleware, checkSubscription);

router.post('/', authorize('admin', 'editor'), addReturn);
router.get('/', getReturns);
router.delete('/:id', authorize('admin'), deleteReturn);

module.exports = router;
