/**
 * كاش بسيط في ذاكرة الـinstance.
 * الهدف: كل طلب محمي كان بيعمل 3 رحلات داتابيز (مستخدم، اشتراك، خطة) قبل ما يبدأ شغله.
 * الكاش بيقللهم لرحلة واحدة كل 60 ثانية لكل مستخدم/شركة.
 * ملاحظة: الكاش مقفول في التستات عشان الاختبارات تشوف الداتا الطازة دايمًا.
 */
const ENABLED = process.env.NODE_ENV !== 'test';
const MAX_KEYS = 5000;

const store = new Map();

function get(key) {
    if (!ENABLED) return null;
    const hit = store.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
        store.delete(key);
        return null;
    }
    return hit.value;
}

function set(key, value, ttlMs) {
    if (!ENABLED) return value;
    if (store.size >= MAX_KEYS) {
        const now = Date.now();
        for (const [k, v] of store) {
            if (v.expiresAt <= now) store.delete(k);
        }
        if (store.size >= MAX_KEYS) store.clear();
    }
    store.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
}

function del(key) {
    store.delete(key);
}

module.exports = { get, set, del };
