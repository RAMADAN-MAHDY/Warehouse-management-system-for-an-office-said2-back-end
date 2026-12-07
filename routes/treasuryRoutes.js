const express = require('express');
const router = express.Router();
const protect = require('../middleware/protectMiddleware');
const tenantMiddleware = require('../middleware/tenantMiddleware');
const authorize = require('../middleware/authorize');
const validate = require('../middleware/validateMiddleware');
const { checkSubscription } = require('../middleware/subscriptionMiddleware');
const {
    accountCreateSchema,
    accountUpdateSchema,
    entryCreateSchema,
    transferSchema,
    voidSchema,
} = require('../validations/treasuryValidation');
const {
    listAccounts,
    createAccount,
    updateAccount,
    setAccountState,
    deleteAccount,
    listEntries,
    createEntry,
    voidEntry,
    createTransfer,
    voidTransfer,
    getSummary,
    exportEntries,
} = require('../controllers/treasuryController');

// نفس حماية باقي النظام: تسجيل دخول + عزل الشركة + الاشتراك
router.use(protect, tenantMiddleware);
router.use(checkSubscription);

router.get('/summary', getSummary);
router.get('/export', exportEntries);

router.get('/accounts', listAccounts);
router.post('/accounts', authorize('admin', 'editor'), validate(accountCreateSchema), createAccount);
router.put('/accounts/:id', authorize('admin', 'editor'), validate(accountUpdateSchema), updateAccount);
router.post('/accounts/:id/close', authorize('admin'), setAccountState);
router.post('/accounts/:id/open', authorize('admin'), setAccountState);
router.delete('/accounts/:id', authorize('admin'), deleteAccount);

router.get('/entries', listEntries);
router.post('/entries', authorize('admin', 'editor'), validate(entryCreateSchema), createEntry);
router.post('/entries/:id/void', authorize('admin', 'editor'), validate(voidSchema), voidEntry);

router.post('/transfers', authorize('admin', 'editor'), validate(transferSchema), createTransfer);
router.post('/transfers/:groupId/void', authorize('admin', 'editor'), validate(voidSchema), voidTransfer);

module.exports = router;
