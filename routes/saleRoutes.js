const express = require('express');
const router = express.Router();
const protect = require('../middleware/protectMiddleware');
const tenantMiddleware = require('../middleware/tenantMiddleware');
const authorize = require('../middleware/authorize');
const {
    addSaleInvoice,
    getSaleInvoices,
    updateSaleInvoice,
    deleteSaleInvoice,
    bulkDeleteSaleInvoices,
    exportSalesToExcel,
    getSalesByRepresentative,
    getSaleInvoiceAuditLogs,
    addSaleInvoicePayment,
    addSaleInvoiceGroup,
    addGroupPayment,
    getSaleInvoiceGroup,
    backfillSaleInvoiceNumbers
} = require('../controllers/saleController');
const validate = require('../middleware/validateMiddleware');
const {
    saleSchema,
    updateSaleSchema,
    bulkDeleteSchema,
    addSaleInvoicePaymentSchema,
    addSaleGroupSchema,
    addGroupPaymentSchema
} = require('../validations/saleValidation');

const { checkSubscription, checkLimit } = require('../middleware/subscriptionMiddleware');

// تطبيق حماية JWT وعزل العميل على جميع المسارات
router.use(protect, tenantMiddleware);
router.use(checkSubscription);

router.get('/export', exportSalesToExcel);
router.get('/representative/:representativeId', getSalesByRepresentative);
router.get('/group/:groupId', getSaleInvoiceGroup);
router.post('/group', authorize('admin', 'editor'), checkLimit('sales'), validate(addSaleGroupSchema), addSaleInvoiceGroup);
router.post('/group/:groupId/payment', authorize('admin', 'editor'), validate(addGroupPaymentSchema), addGroupPayment);
// ترقيم الفواتير القديمة للشركة بالترتيب الزمني (مرة واحدة، idempotent)
router.post('/backfill-numbers', authorize('admin'), backfillSaleInvoiceNumbers);
router.get('/:id/audit-logs', getSaleInvoiceAuditLogs);
router.post('/:id/payment', authorize('admin', 'editor'), validate(addSaleInvoicePaymentSchema), addSaleInvoicePayment);
router.post('/', authorize('admin', 'editor'), checkLimit('sales'), validate(saleSchema), addSaleInvoice);
router.get('/', getSaleInvoices);
router.put('/:id', authorize('admin', 'editor'), validate(updateSaleSchema), updateSaleInvoice);
router.delete('/:id', authorize('admin'), deleteSaleInvoice);
router.post('/bulk-delete', authorize('admin'), validate(bulkDeleteSchema), bulkDeleteSaleInvoices);

module.exports = router;
