// إعادة المحاولة تلقائيًا للمعاملات اللي بتفشل بسبب تعارض كتابة (WriteConflict)
// أو معاملة اتلغت (TransientTransactionError) — بدل ما ترجع 500 إنجليزي للمستخدم

const TRANSIENT_CODES = new Set([112, 251, 244, 24, 262]);

const TRANSIENT_PATTERNS = [
    /WriteConflict/i,
    /Write conflict/i,
    /TransientTransactionError/i,
    /NoSuchTransaction/i,
    /does not match any in-progress transactions/i,
    /has been aborted/i,
    /deadlock/i,
    /Please retry your operation/i,
];

const BUSY_MESSAGE = 'السيرفر مشغول، جرّب تاني.';

const isTransientError = (error) => {
    if (!error) return false;
    if (TRANSIENT_CODES.has(Number(error.code))) return true;
    if (typeof error.hasErrorLabel === 'function' && error.hasErrorLabel('TransientTransactionError')) return true;
    const message = String(error.message || error);
    return TRANSIENT_PATTERNS.some((rx) => rx.test(message));
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// res وهمي بيسجّل الرد بدل ما يبعته، عشان نقدر نعيد المحاولة من غير ما نبعت رد مرتين
const captureResponse = (res) => {
    const captured = { status: 200, body: undefined, sent: false };
    const fake = {
        status(code) {
            captured.status = code;
            return fake;
        },
        json(body) {
            captured.body = body;
            captured.sent = true;
            return fake;
        },
        send(body) {
            captured.body = body;
            captured.sent = true;
            return fake;
        },
        setHeader() {
            return fake;
        },
        getHeader() {
            return undefined;
        },
        end() {
            captured.sent = true;
            return fake;
        },
        get headersSent() {
            return false;
        },
        locals: res.locals,
    };
    return { fake, captured };
};

/**
 * بينفّذ هاندلر بيعمل معاملة، ولو فشل بسبب تعارض كتابة بيعيد المحاولة.
 * المحاولات 10 بفاصل أسي مع jitter (50 → 100 → 200 → 400 مللي كحد أقصى)،
 * وبسقف زمني إجمالي ~2.6 ثانية عشان الطلب ما يعلّقش.
 * لو لسه فاشل بيرجع 503 برسالة عربية مفهومة بدل 500 إنجليزي.
 */
const withTransactionRetry = (handler, { attempts = 10, baseDelayMs = 50, maxDelayMs = 400, maxElapsedMs = 2600 } = {}) =>
    async function wrappedHandler(req, res) {
        const startedAt = Date.now();
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            // سقف زمني إجمالي: لو الشغل نفسه استهلك الوقت، منكملش محاولات عشان الرد ما يتأخرش
            if (attempt > 1 && Date.now() - startedAt >= maxElapsedMs) break;
            const { fake, captured } = captureResponse(res);
            let thrown = null;
            try {
                await handler(req, fake);
            } catch (error) {
                thrown = error;
            }

            if (thrown) {
                if (!isTransientError(thrown)) {
                    console.error('Handler Error:', thrown);
                    return res.status(500).json({ status: false, message: thrown.message || BUSY_MESSAGE, data: null });
                }
            } else if (captured.sent) {
                const transient = captured.status >= 500 && isTransientError(captured.body);
                if (!transient) {
                    res.status(captured.status);
                    if (captured.body !== undefined) return res.json(captured.body);
                    return res.end();
                }
            } else {
                // مفيش رد ولا خطأ — مش متوقع، بنرجع رسالة الانشغال
                return res.status(503).json({ status: false, message: BUSY_MESSAGE, data: null, type: 'SERVER_BUSY' });
            }

            // فاصل أسي مع jitter: 50/100/200/400، والانتظار عشوائي في نص المدى عشان المحاولات ما تتخانقش
            if (attempt < attempts) {
                const ceiling = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
                const wait = Math.floor(ceiling / 2 + Math.random() * (ceiling / 2));
                if (Date.now() - startedAt + wait > maxElapsedMs) break;
                await sleep(wait);
            }
        }
        return res.status(503).json({ status: false, message: BUSY_MESSAGE, data: null, type: 'SERVER_BUSY' });
    };

module.exports = { withTransactionRetry, isTransientError, BUSY_MESSAGE };
