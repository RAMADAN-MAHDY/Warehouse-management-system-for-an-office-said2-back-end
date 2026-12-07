const express = require('express');
const router = express.Router();
const protect = require('../middleware/protectMiddleware');
const tenantMiddleware = require('../middleware/tenantMiddleware');
const authorize = require('../middleware/authorize');
const {
    getAllItems,
    getLowStockItems,
    searchItems,
    addItem,
    updateItem,
    exportToExcel,
    exportLowStockToExcel,
    deleteItem,
    archiveItem,
    restoreItem,
    updateExpense,
    deleteExpense,
    getItemMovements,
    getDuplicateModelNumbers,
    enableModelUniqueIndex
} = require('../controllers/itemController');
const validate = require('../middleware/validateMiddleware');
const { itemCreateSchema, itemUpdateSchema, expenseSchema } = require('../validations/itemValidation');
const { checkSubscription, checkLimit } = require('../middleware/subscriptionMiddleware');

// تطبيق حماية JWT وعزل العميل على جميع المسارات
router.use(protect, tenantMiddleware);
router.use(checkSubscription);

router.get('/', getAllItems);
router.get('/low-stock', getLowStockItems);
router.get('/low-stock/export', exportLowStockToExcel);
router.get('/search', searchItems);
// تقرير التكرارات وتفعيل الفهرس الفريد (لصاحب الشركة بس)
router.get('/duplicate-models', authorize('admin'), getDuplicateModelNumbers);
router.post('/enable-model-unique-index', authorize('admin'), enableModelUniqueIndex);
router.get('/:id/movements', getItemMovements);
router.post('/', authorize('admin', 'editor'), checkLimit('items'), validate(itemCreateSchema), addItem);
router.put('/:id', authorize('admin', 'editor'), validate(itemUpdateSchema), updateItem);
// الأرشفة بنفس صلاحية تعديل الأصناف (صاحب الشركة والمحرر)
router.put('/:id/archive', authorize('admin', 'editor'), archiveItem);
router.put('/:id/restore', authorize('admin', 'editor'), restoreItem);
router.delete('/:id', authorize('admin'), deleteItem);
router.get('/export', exportToExcel);

// مصروفات
router.put('/expenses/:id', authorize('admin', 'editor'), validate(expenseSchema), updateExpense);
router.delete('/expenses/:id', authorize('admin'), deleteExpense);

module.exports = router;
