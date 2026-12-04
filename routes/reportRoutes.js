const express = require('express');
const router = express.Router();
const protect = require('../middleware/protectMiddleware');
const tenantMiddleware = require('../middleware/tenantMiddleware');
const {
    getSummary,
    getAiOverview,
    getDailySummary,
    getSalesReport,
    getInventoryReport,
    getProfitReport,
    getStockMovements
} = require('../controllers/reportController');
const validate = require('../middleware/validateMiddleware');
const { reportQuerySchema } = require('../validations/reportValidation');

// جميع مسارات التقارير محمية بـ JWT وتنفيذ عزل العميل
router.use(protect, tenantMiddleware);

// GET /api/reports/summary - ملخص شامل للعميل
router.get('/summary', validate(reportQuerySchema, 'query'), getSummary);

// GET /api/reports/ai-overview - ملخص خفيف ومخصص للـ AI
router.get('/ai-overview', getAiOverview);

// GET /api/reports/daily?days=7 - بيانات يومية للرسم البياني
router.get('/daily', getDailySummary);

// GET /api/reports/sales - تقرير المبيعات
router.get('/sales', validate(reportQuerySchema, 'query'), getSalesReport);

// GET /api/reports/inventory - تقرير المخزون
router.get('/inventory', validate(reportQuerySchema, 'query'), getInventoryReport);

// GET /api/reports/profit - تقرير الأرباح
router.get('/profit', validate(reportQuerySchema, 'query'), getProfitReport);

// GET /api/reports/stock-movements - تقرير حركة المخزون
router.get('/stock-movements', validate(reportQuerySchema, 'query'), getStockMovements);

module.exports = router;
