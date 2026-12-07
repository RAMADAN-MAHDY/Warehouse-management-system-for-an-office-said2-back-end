const Plan = require('../models/Plan');
const Subscription = require('../models/Subscription');
const cache = require('./cache');

// كاش قصير للخطة: كانت بتتقرأ من الداتابيز في كل طلب محمي
const PLAN_CACHE_TTL_MS = 60 * 1000;

const LIMIT_KEYS = ['maxItems', 'maxSales', 'maxExpenses', 'maxAiTokensPerCycle'];

/**
 * يرجّع حدود الاشتراك مطابقة لحدود خطته الحالية في قاعدة البيانات،
 * ويصلّح الاشتراكات القديمة اللي اتخزنت بحدود قديمة (مثلاً 200).
 */
const resolveEffectiveLimits = async (subscription) => {
    if (!subscription) return null;
    try {
        const planKey = `plan:${subscription.planType}`;
        let plan = cache.get(planKey);
        if (!plan) {
            plan = await Plan.findOne({ id: subscription.planType }).lean();
            if (plan) cache.set(planKey, plan, PLAN_CACHE_TTL_MS);
        }
        if (!plan || !plan.limits) return subscription.limits;

        const current = subscription.limits || {};
        const same = LIMIT_KEYS.every((key) => Number(current[key]) === Number(plan.limits[key]));
        if (same) return current;

        await Subscription.updateOne({ _id: subscription._id }, { $set: { limits: plan.limits } });
        return plan.limits;
    } catch (error) {
        console.error('resolveEffectiveLimits error:', error.message);
        return subscription.limits;
    }
};

module.exports = { resolveEffectiveLimits, LIMIT_KEYS };
