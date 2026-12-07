const Subscription = require('../models/Subscription');
const Item = require('../models/Item');
const SaleInvoice = require('../models/SaleInvoice');
const Purchase = require('../models/Purchase');
const Expense = require('../models/Expense');
const { resolveEffectiveLimits } = require('../utils/planLimits');
const cache = require('../utils/cache');

// كاش قصير للاشتراك: كان بيتقرأ من الداتابيز في كل طلب
const SUB_CACHE_TTL_MS = 60 * 1000;
const subKey = (customerId) => `sub:${customerId}`;

// القراءة والتصدير مسموحين حتى لو الاشتراك منتهي — المنع على الكتابة بس
const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Middleware للتحقق من حالة الاشتراك قبل تنفيذ العمليات الحساسة
 */
const checkSubscription = async (req, res, next) => {
    // تخطي التحقق للمسؤولين (superadmin)
    if (req.user && req.user.role === 'superadmin') {
        return next();
    }

    try {
        let subscription = cache.get(subKey(req.customerId));
        if (!subscription) {
            subscription = await Subscription.findOne({ customerId: req.customerId }).lean();
            if (subscription) cache.set(subKey(req.customerId), subscription, SUB_CACHE_TTL_MS);
        }

        if (!subscription) {
            if (READ_ONLY_METHODS.has(req.method)) return next();
            return res.status(402).json({
                status: false,
                message: 'لا يوجد اشتراك نشط لهذا الحساب. يرجى الاشتراك للمتابعة.',
                type: 'SUBSCRIPTION_REQUIRED'
            });
        }

        // التحقق من تاريخ انتهاء الصلاحية
        const now = new Date();
        if (subscription.endDate < now) {
            if (subscription.status !== 'expired') {
                subscription.status = 'expired';
                await Subscription.updateOne({ _id: subscription._id }, { $set: { status: 'expired' } });
                cache.del(subKey(req.customerId));
            }
            if (READ_ONLY_METHODS.has(req.method)) {
                req.subscription = subscription;
                return next();
            }
            return res.status(402).json({
                status: false,
                message: 'انتهت صلاحية اشتراكك. يرجى تجديد الاشتراك للمتابعة.',
                type: 'SUBSCRIPTION_EXPIRED'
            });
        }

        if (subscription.status !== 'active') {
            return res.status(403).json({
                status: false,
                message: 'تم إيقاف حسابك مؤقتاً. يرجى التواصل مع الدعم الفني.',
                type: 'ACCOUNT_RESTRICTED'
            });
        }

        // مزامنة الحدود مع خطة الاشتراك الحالية قبل تمرير الطلب
        const effectiveLimits = await resolveEffectiveLimits(subscription);
        if (effectiveLimits) subscription.limits = effectiveLimits;

        // إذا كان كل شيء تمام، انتقل للمرحلة التالية
        req.subscription = subscription;
        next();
    } catch (error) {
        console.error('Subscription Middleware Error:', error);
        return res.status(500).json({ status: false, message: 'حدث خطأ أثناء فحص حالة الاشتراك', error: error.message });
    }
};

/**
 * Middleware للتحقق من حدود الاستهلاك قبل العمليات (مثل إضافة منتج أو فاتورة)
 */
const checkLimit = (resource) => {
    return async (req, res, next) => {
        // تخطي التحقق للمسؤولين
        if (req.user && req.user.role === 'superadmin') {
            return next();
        }

        try {
            // ملاحظة: req.subscription يتم تعيينه في checkSubscription
            let subscription = req.subscription;
            
            if (!subscription) {
                subscription = await Subscription.findOne({ customerId: req.customerId });
            }

            if (!subscription || subscription.status !== 'active') {
                return res.status(402).json({
                    status: false,
                    message: 'يجب أن يكون لديك اشتراك نشط.',
                    type: 'SUBSCRIPTION_REQUIRED'
                });
            }

            // خريطة الموارد للحدود
            const limitsMap = {
                items: { limit: 'maxItems' },
                sales: { limit: 'maxSales' },
                expenses: { limit: 'maxExpenses' }
            };

            const config = limitsMap[resource];
            if (!config) return next();

            // مورد مش متسجل في الخطة (أو قيمته مش رقم صالح) = غير محدود، سلوك افتراضي آمن
            // بدل ما يتقفل على صفر ويرفض كل إضافة. الصفر المتسجل صراحة لسه بيمنع.
            const rawLimit = subscription.limits?.[config.limit];
            if (rawLimit === undefined || rawLimit === null || rawLimit === '') return next();
            const limit = Number(rawLimit);
            if (!Number.isFinite(limit) || limit < 0) return next();
            
            // حساب الاستهلاك الفعلي حالياً لضمان الدقة
            let currentUsage = 0;
            const cid = req.customerId;
            
            if (resource === 'items') {
                currentUsage = await Item.countDocuments({ customerId: cid });
            } else if (resource === 'sales') {
                const salesCount = await SaleInvoice.countDocuments({ customerId: cid });
                const purchasesCount = await Purchase.countDocuments({ customerId: cid });
                currentUsage = salesCount + purchasesCount;
            } else if (resource === 'expenses') {
                currentUsage = await Expense.countDocuments({ customerId: cid });
            }

            // حساب عدد العناصر المطلوبة في هذا الطلب (مثال: البيع الجماعي بـ N أصناف)
            let requestedCount = 1;
            if (resource === 'sales' && req.body?.items && Array.isArray(req.body.items)) {
                requestedCount = req.body.items.length;
            } else if (resource === 'items' && Array.isArray(req.body)) {
                requestedCount = req.body.length;
            }

            if (currentUsage + requestedCount > limit) {
                const resourceNameAr = resource === 'items' ? 'منتج' : resource === 'sales' ? 'عملية (بيع/شراء)' : 'مصروف';
                const remaining = Math.max(0, limit - currentUsage);
                return res.status(400).json({
                    status: false,
                    message: `العملية المطلوبة تتطلب ${requestedCount} ${resourceNameAr}، ولكن المتبقي في خطتك هو ${remaining} فقط (الحد الأقصى: ${limit}). يرجى ترقية الاشتراك للمتابعة.`,
                    type: 'LIMIT_REACHED'
                });
            }

            next();
        } catch (error) {
            console.error('Check Limit Middleware Error:', error);
            next();
        }
    };
};

module.exports = {
    checkSubscription,
    checkLimit
};
