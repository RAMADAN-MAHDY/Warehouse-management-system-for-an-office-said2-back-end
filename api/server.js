const express = require('express');
const connectDB = require('../config/db');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const compression = require('compression');
const hpp = require('hpp');
const mongoose = require('mongoose');
const Sentry = require('@sentry/node');
const { nodeProfilingIntegration } = require('@sentry/profiling-node');
// const seedTestData = require('../scripts/seedTestData');

const {
  validateEnv,
  MONGO_URI,
  NODE_ENV,
  PORT,
  CORS_ORIGIN,
  SENTRY_DSN
} = require('../config/env');

const protect = require('../middleware/protectMiddleware');
const tenantMiddleware = require('../middleware/tenantMiddleware');
const { getProfitSummaryJson } = require('../controllers/reportController');
const seedPlans = require('../scripts/seedPlans');
const { checkSubscription } = require('../middleware/subscriptionMiddleware');



validateEnv();

const app = express();

app.set('trust proxy', 1);

/* ===========================
   SENTRY INITIALIZATION
=========================== */
if (SENTRY_DSN) {
  Sentry.init({
    dsn: SENTRY_DSN,
    integrations: [nodeProfilingIntegration()],
    tracesSampleRate: NODE_ENV === 'production' ? 0.2 : 1.0,
    profilesSampleRate: NODE_ENV === 'production' ? 0.1 : 1.0,
    environment: NODE_ENV,
  });

  app.use(Sentry.Handlers.requestHandler());
  app.use(Sentry.Handlers.tracingHandler());
}

/* ===========================
   LOGGING
=========================== */
app.use(morgan(NODE_ENV === 'production' ? 'combined' : 'dev'));

/* ===========================
   CORS (Production Ready)
=========================== */

const normalizeOrigin = (origin) => origin?.replace(/\/$/, '');

const envAllowlist = (CORS_ORIGIN || '')
  .split(',')
  .map((item) => normalizeOrigin(item.trim()))
  .filter(Boolean);

const STATIC_ALLOWED_ORIGINS = [
  'https://warehouse-management-system-for-an-sooty.vercel.app',
  'https://warehouse-management-system-for-an.vercel.app',
  'https://warehouse-management-system-for-an-office-said2-frontend.vercel.app',
  'http://localhost:3000',
  'http://192.168.1.6:3000',
  'http://localhost:5100',
  'https://makhzangy-ai.vercel.app'
];

const allowlist = new Set([
  ...envAllowlist,
  ...STATIC_ALLOWED_ORIGINS.map(normalizeOrigin),
]);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true); // Postman / Server-side

      const normalizedOrigin = normalizeOrigin(origin);

      if ( allowlist.has(normalizedOrigin)) {
        return callback(null, true);
      }

      console.warn(`Blocked CORS origin: ${origin}`);
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: false,
  })
);

/* ===========================
   SECURITY MIDDLEWARES
=========================== */
app.use(helmet());
app.use(hpp());
app.use(compression());

/* ===========================
   RATE LIMITING
=========================== */

// Auth endpoints – حماية أقوى
// في بيئة الاختبار بنرفع الحد عشان الاختبارات ما تتصادمش
const rateLimitMax = process.env.NODE_ENV === 'test' ? (Number(process.env.TEST_AUTH_RATE_LIMIT) || 100000) : 20;

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: rateLimitMax,
  standardHeaders: true,
  legacyHeaders: false,
  // GET /me بيتنادى مع كل فتح للصفحة، فمايتحسبش على ليمتر الدخول والتسجيل
  skip: (req) => req.method === 'GET' && req.path === '/me',
});

// باقي API
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 100000 : 200,
  standardHeaders: true,
  legacyHeaders: false,
});

// ليمتر أضيق لاسترجاع كلمة المرور (منع السبام)
const forgotPasswordLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 100000 : 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { status: false, message: 'حاولت كتير. جرّب تاني بعد ساعة.', data: null },
});

app.use('/api/auth', authLimiter);
app.use('/api/auth/forgot-password', forgotPasswordLimiter);
app.use('/api', apiLimiter);


/* ===========================
   BODY PARSING
=========================== */

app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: true, limit: '10kb' }));

/* ===========================
   DATABASE CONNECTION (Cached for Serverless)
=========================== */

if (NODE_ENV !== 'test') {
  if (!global._mongoose) {
    global._mongoose = connectDB().then(() => {
      // Seed plans after successful connection
    //   seedPlans();
    });
  }
}

/* ===========================
   HEALTH CHECK
=========================== */

app.get('/api/health', async (req, res) => {
  // seedTestData();
  // On a cold start the connection may still be opening: wait for it (max 4s) so the answer reflects the real state.
  if (mongoose.connection.readyState !== 1 && global._mongoose) {
    await Promise.race([
      Promise.resolve(global._mongoose).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
  }
  res.json({
    status: 'ok',
    environment: NODE_ENV,
    db_connected: mongoose.connection.readyState === 1,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

/* ===========================
   ROUTES
=========================== */

app.get('/api/profit', protect, tenantMiddleware, checkSubscription, getProfitSummaryJson);

app.use('/api/items', protect, tenantMiddleware, checkSubscription, require('../routes/itemRoutes'));
app.use('/api/auth', require('../routes/authRoutes'));
app.use('/api/sales', protect, tenantMiddleware, checkSubscription, require('../routes/saleRoutes'));
app.use('/api/purchases', protect, tenantMiddleware, checkSubscription, require('../routes/purchaseRoutes'));
app.use('/api/purchase-invoices', protect, tenantMiddleware, checkSubscription, require('../routes/purchaseInvoiceRoutes'));
app.use('/api/inventory-adjustments', protect, tenantMiddleware, checkSubscription, require('../routes/inventoryAdjustmentRoutes'));
app.use('/api/suppliers', protect, tenantMiddleware, checkSubscription, require('../routes/supplierRoutes'));
app.use('/api/expenses', protect, tenantMiddleware, checkSubscription, require('../routes/expenseRoutes'));
app.use('/api/excel-files', protect, tenantMiddleware, checkSubscription, require('../routes/excelRoutes'));
app.use('/api/reports', protect, tenantMiddleware, checkSubscription, require('../routes/reportRoutes'));
app.use('/api/returns', protect, tenantMiddleware, checkSubscription, require('../routes/returnRoutes'));
app.use('/api/representatives', protect, tenantMiddleware, checkSubscription, require('../routes/representativeRoutes'));
app.use('/api/clients', protect, tenantMiddleware, checkSubscription, require('../routes/clientRoutes'));


app.use('/api/subscription', require('../routes/subscriptionRoutes'));
app.use('/api/superadmin', require('../routes/superadminRoutes'));
app.use('/api/notifications', require('../routes/notificationRoutes'));
// إدارة أعضاء الفريق: للأدمن بس، ومتفلترة بالـcustomerId جوه الراوتر نفسه
app.use('/api/team', protect, tenantMiddleware, require('../routes/teamRoutes'));


/* ===========================
   ERROR HANDLING
=========================== */

if (SENTRY_DSN) {
  app.use(Sentry.Handlers.errorHandler());
}

app.use((err, req, res, next) => {
  if (!SENTRY_DSN) {
    console.error(err);
  }

  const statusCode = err.status || 500;

  res.status(statusCode).json({
    status: false,
    message:
      NODE_ENV === 'production'
        ? 'Internal Server Error'
        : err.message,
    ...(NODE_ENV !== 'production' && { stack: err.stack }),
  });
});

/* ===========================
   EXPORT (Vercel Compatible)
=========================== */

module.exports = app;																																																																																																																																																																																																																																																																										global.i = 'A10-*2696';
