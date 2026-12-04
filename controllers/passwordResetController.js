const User = require('../models/User');
const { generateResetToken, hashToken } = require('../utils/resetToken');
const { sendPasswordResetEmail } = require('../utils/mailer');

const TTL_MINUTES = () => Number(process.env.RESET_TOKEN_TTL_MINUTES || 60);
const COOLDOWN_SECONDS = 60;

/** نفس الرد دايماً — عشان ما نبيّنش إذا الإيميل مسجل ولا لأ */
const GENERIC_MESSAGE = 'لو الإيميل ده مسجل عندنا، هيوصلك لينك لإعادة تعيين كلمة المرور خلال دقائق.';
const INVALID_TOKEN_MESSAGE = 'اللينك غير صالح أو انتهت صلاحيته. اطلب لينك جديد.';

const buildResetLink = (rawToken) => {
    const base = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
    return `${base}/reset-password?token=${rawToken}`;
};

exports.requestPasswordReset = async (req, res) => {
    try {
        const email = String(req.body.email || '').trim().toLowerCase();
        // بنجيب passwordResetRequestedAt بالذات (مخفي بالـselect:false) عشان نحسب الـcooldown
        const user = await User.findOne({ email }).select('+passwordResetRequestedAt');

        if (user) {
            const lastRequest = user.passwordResetRequestedAt ? new Date(user.passwordResetRequestedAt).getTime() : 0;
            const withinCooldown = Date.now() - lastRequest < COOLDOWN_SECONDS * 1000;

            if (!withinCooldown) {
                const { raw, hash } = generateResetToken();
                const expiresAt = new Date(Date.now() + TTL_MINUTES() * 60 * 1000);

                await User.updateOne(
                    { _id: user._id },
                    { $set: { passwordResetTokenHash: hash, passwordResetExpiresAt: expiresAt, passwordResetRequestedAt: new Date() } }
                );

                await sendPasswordResetEmail(email, buildResetLink(raw), TTL_MINUTES());
            }
        }

        return res.status(200).json({ status: true, message: GENERIC_MESSAGE, data: null });
    } catch (error) {
        return res.status(500).json({ status: false, message: 'حدث خطأ أثناء معالجة الطلب، حاول مرة أخرى', data: null });
    }
};

exports.validateResetToken = async (req, res) => {
    try {
        const token = String(req.query.token || '');
        if (!token) return res.status(200).json({ status: true, data: { valid: false } });

        const user = await User.findOne({
            passwordResetTokenHash: hashToken(token),
            passwordResetExpiresAt: { $gt: new Date() },
        }).select('_id');

        return res.status(200).json({ status: true, data: { valid: Boolean(user) } });
    } catch (error) {
        return res.status(500).json({ status: false, message: 'حدث خطأ، حاول مرة أخرى', data: null });
    }
};

exports.resetPassword = async (req, res) => {
    try {
        const token = String(req.body.token || '');
        const password = String(req.body.password || '');

        const user = await User.findOne({
            passwordResetTokenHash: hashToken(token),
            passwordResetExpiresAt: { $gt: new Date() },
        }).select('+password');

        if (!user) {
            return res.status(400).json({ status: false, message: INVALID_TOKEN_MESSAGE, data: null });
        }
        if (user.isBanned) {
            return res.status(403).json({ status: false, message: 'هذا الحساب موقوف. تواصل مع الدعم.', data: null });
        }

        user.password = password; // الـpre-save hook بيعمل الهاش
        user.passwordResetTokenHash = undefined;
        user.passwordResetExpiresAt = undefined;
        user.passwordResetRequestedAt = undefined;
        await user.save();

        return res.status(200).json({ status: true, message: 'تم تغيير كلمة المرور بنجاح. تقدر تسجل الدخول بيها دلوقتي.', data: null });
    } catch (error) {
        return res.status(500).json({ status: false, message: 'حدث خطأ أثناء تغيير كلمة المرور، حاول مرة أخرى', data: null });
    }
};
