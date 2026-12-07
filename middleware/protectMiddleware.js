const jwt = require('jsonwebtoken');
const User = require('../models/User');
const cache = require('../utils/cache');

// كاش قصير للمستخدم: كل طلب محمي كان بيعمل رحلة داتابيز عشان يجيب المستخدم
const USER_CACHE_TTL_MS = 60 * 1000;

const protectMiddleware = async (req, res, next) => {
    let token;
    if (
        req.headers.authorization &&
        req.headers.authorization.startsWith('Bearer')
    ) {
        token = req.headers.authorization.split(' ')[1];
    }

    if (!token) {
        return res.status(401).json({ status: false, message: 'يجب تسجيل الدخول أولاً', data: null });
    }

    // التحقق من التوكن نفسه: أي توكن غلط أو منتهي بيرجع 401
    let decoded;
    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (error) {
        return res.status(401).json({ status: false, message: 'انتهت الجلسة، يرجى تسجيل الدخول من جديد', data: null });
    }

    try {
        const cacheKey = `user:${decoded.id}`;
        let user = cache.get(cacheKey);
        if (!user) {
            user = await User.findById(decoded.id).select('-password').lean();
            if (user) cache.set(cacheKey, user, USER_CACHE_TTL_MS);
        }
        req.user = user;
        if (!req.user) {
            return res.status(401).json({ status: false, message: 'انتهت الجلسة، يرجى تسجيل الدخول من جديد', data: null });
        }

        // أي توكن اتولد قبل آخر تسجيل خروج بيبقى لاغي
        if (Number(decoded.v || 0) !== Number(req.user.tokenVersion || 0)) {
            return res.status(401).json({ status: false, message: 'انتهت الجلسة، يرجى تسجيل الدخول من جديد', data: null });
        }

        if (req.user.isBanned) {
            return res.status(403).json({ status: false, message: 'تم حظر حسابك. يرجى التواصل مع الإدارة.', data: null });
        }

        // نقل customerId إلى req مباشرةً لسهولة الوصول
        req.customerId = req.user.customerId;
        next();
    } catch (error) {
        // خطأ مؤقت في قاعدة البيانات مش انتهاء جلسة: منسجّلش خروج المستخدم بسببه
        console.error('protectMiddleware db error:', error.message);
        return res.status(503).json({
            status: false,
            message: 'السيرفر مشغول، جرّب تاني.',
            data: null,
            type: 'SERVER_BUSY',
        });
    }
};

module.exports = protectMiddleware;
