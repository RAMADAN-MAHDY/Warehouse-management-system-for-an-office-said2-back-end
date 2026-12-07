const crypto = require('crypto');

/**
 * توليد توكن استرجاع كلمة المرور.
 * بيرجع التوكن الخام (اللي بيتبعت في اللينك) والهاش (اللي بيتخزن في الداتابيز).
 */
const generateResetToken = () => {
    const raw = crypto.randomBytes(32).toString('hex');
    return { raw, hash: hashToken(raw) };
};

/** هاش SHA-256 لأي توكن — عشان ما نخزنش التوكن الخام أبداً */
const hashToken = (raw) => crypto.createHash('sha256').update(String(raw)).digest('hex');

module.exports = { generateResetToken, hashToken };
