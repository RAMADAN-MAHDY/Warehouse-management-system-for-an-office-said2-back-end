const express = require('express');
const connectDB = require('../config/db');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const morgan = require('morgan');
const compression = require('compression');
const hpp = require('hpp');
const mongoose = require('mongoose');
// Sentry بيتحمّل بس لو فيه DSN مضبوط: تحميله مع الـprofiling في كل cold start
// كان بيكلّف وقت بدون أي فايدة لما الإعداد مش موجود
let Sentry = null;
let nodeProfilingIntegration = null;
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
  Sentry = require('@sentry/node');
  ({ nodeProfilingIntegration } = require('@sentry/profiling-node'));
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
   BODY PARSING
=========================== */

// لازم يكون قبل الليمترز عشان ليمتر الدخول يقدر يقرا اسم المستخدم من الـbody
app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: true, limit: '10kb' }));

/* ===========================
   RATE LIMITING
=========================== */

// Auth endpoints – حماية أقوى
// في بيئة الاختبار بنرفع الحد عشان الاختبارات ما تتصادمش
const authAttemptMax = process.env.NODE_ENV === 'test' ? (Number(process.env.TEST_AUTH_RATE_LIMIT) || 100000) : 10;
const authIpMax = process.env.NODE_ENV === 'test' ? (Number(process.env.TEST_AUTH_IP_LIMIT) || 100000) : 50;

// مفتاح محاولات الدخول: اسم المستخدم نفسه مش الـIP، عشان مكتب كله ورا خط واحد
// ما يتقفلش على كل الموظفين بسبب محاولات حد فيهم. وسقف أعلى لكل IP كاحتياطي.
const authKeyForUser = (req) => {
  const raw = (req.body && (req.body.username || req.body.email)) || '';
  const key = String(raw).trim().toLowerCase();
  return key ? `login:${key}` : `login-ip:${ipKeyGenerator(req.ip)}`;
};

const authUserLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: authAttemptMax,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: authKeyForUser,
  // GET /me بيتنادى مع كل فتح للصفحة، فمايتحسبش على ليمتر الدخول والتسجيل
  skip: (req) => req.method === 'GET' && req.path === '/me',
  message: { status: false, message: 'محاولات دخول كتير. استنى شوية وجرّب تاني.', type: 'RATE_LIMITED', data: null }
});

const authIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: authIpMax,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  skip: (req) => req.method === 'GET' && req.path === '/me',
  message: { status: false, message: 'محاولات دخول كتير من نفس الشبكة. استنى شوية وجرّب تاني.', type: 'RATE_LIMITED', data: null }
});

// باقي API
// الحد الأساسي بقى لكل مستخدم مسجل (من التوكن) بدل الـIP، لأن الـIP الواحد
// ممكن يكون مكتب كامل ورا نفس خط الإنترنت، وكان بيقفل السيستم على الكل.
// وسقف احتياطي أعلى لكل IP عشان محدش يعمل ضغط غير طبيعي.
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_USER_MAX = process.env.NODE_ENV === 'test' ? 100000 : 1000;
const RATE_IP_MAX = process.env.NODE_ENV === 'test' ? 100000 : 3000;
const RATE_MESSAGE = {
  status: false,
  message: 'طلبات كتير في وقت قصير. استنى شوية وجرّب تاني.',
  type: 'RATE_LIMITED',
  data: null
};

// مفتاح المستخدم من التوكن لو موجود، وإلا نرجع للـIP
const rateKeyForUser = (req) => {
  try {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) {
      const decoded = jwt.verify(auth.slice(7), process.env.JWT_SECRET);
      const uid = decoded && (decoded.id || decoded._id || decoded.userId || decoded.sub);
      if (uid) return `user:${uid}`;
    }
  } catch (e) {
    // توكن غير صالح أو منتهي: نرجع للـIP (الحماية الفعلية على المسار نفسه)
  }
  return `ip:${ipKeyGenerator(req.ip)}`;
};

const apiUserLimiter = rateLimit({
  windowMs: RATE_WINDOW_MS,
  max: RATE_USER_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateKeyForUser,
  message: RATE_MESSAGE
});

const apiIpLimiter = rateLimit({
  windowMs: RATE_WINDOW_MS,
  max: RATE_IP_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  message: RATE_MESSAGE
});

// ليمتر أضيق لاسترجاع كلمة المرور (منع السبام)
const forgotPasswordLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 100000 : 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { status: false, message: 'حاولت كتير. جرّب تاني بعد ساعة.', data: null },
});

app.use('/api/auth', authIpLimiter, authUserLimiter);
app.use('/api/auth/forgot-password', forgotPasswordLimiter);
app.use('/api', apiIpLimiter, apiUserLimiter);


/* ===========================
   BODY PARSING (اتنقلت فوق قبل الليمترز)
=========================== */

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
// الخزينة: مقبوضات ومدفوعات لكل شركة (صناديق + حركات + تحويلات)
app.use('/api/treasury', protect, tenantMiddleware, checkSubscription, require('../routes/treasuryRoutes'));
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

