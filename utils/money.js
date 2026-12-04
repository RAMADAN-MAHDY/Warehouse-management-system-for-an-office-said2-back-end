/**
 * أدوات الحسابات المالية
 * الهدف: كل الأرقام المالية تتخزن وتتحسب بالقرش (خانتين عشريتين) عشان
 * ما تظهرش أرقام زي 268.15999999999997 أو 66.65999999999997 في الواجهة.
 */

const CENT = 100;
const EPS = 1e-9;

/**
 * تقريب المبلغ لأقرب قرشين.
 * @param {number} value
 * @returns {number}
 */
const round2 = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    const sign = n < 0 ? -1 : 1;
    const cents = Math.round(Math.abs(n) * CENT + EPS);
    return (sign * cents) / CENT;
};

/**
 * تحويل رقم إلى قروش صحيحة (لتجنب أخطاء الكسور العشرية في المقارنات).
 * @param {number} value
 * @returns {number}
 */
const toCents = (value) => Math.round(Number(value || 0) * CENT);

/**
 * توزيع مبلغ على مجموعة أوزان (مثلاً سطور فاتورة) بحيث:
 *  - نصيب كل سطر يتناسب مع وزنه (قيمته)
 *  - مجموع الأنصبة = المبلغ بالظبط (بالقرش)
 *  - مافيش سطر ياخد أكتر من وزنه
 * @param {number} amount المبلغ المطلوب توزيعه
 * @param {number[]} weights أوزان التوزيع (قيمة كل سطر)
 * @returns {number[]} نصيب كل وزن
 */
const allocateProportional = (amount, weights) => {
    const list = Array.isArray(weights) ? weights : [];
    const caps = list.map((w) => Math.max(0, round2(w)));
    const result = list.map(() => 0);

    let remainingCents = Math.max(0, toCents(amount));
    if (remainingCents === 0 || caps.length === 0) return result;

    const totalCapCents = caps.reduce((sum, c) => sum + toCents(c), 0);
    if (totalCapCents === 0) return result;

    // لو المبلغ أكبر من مجموع الأوزان، بنحط لكل وزن قيمته كاملة والباقي بيتجاهل
    if (remainingCents >= totalCapCents) {
        return caps.map((c) => round2(c));
    }

    // التوزيع النسبي: نحسب النصيب بالقروش (كسر) ثم نوزع الفروق
    const exact = caps.map((c) => (remainingCents * toCents(c)) / totalCapCents);
    const floors = exact.map((v) => Math.floor(v + EPS));
    let assigned = floors.reduce((sum, v) => sum + v, 0);

    // نوزع القروش المتبقية على أكبر الكسور أولاً
    const order = exact
        .map((v, i) => ({ i, frac: v - Math.floor(v + EPS) }))
        .sort((a, b) => b.frac - a.frac || a.i - b.i);

    let cursor = 0;
    while (assigned < remainingCents && cursor < order.length * 2) {
        const idx = order[cursor % order.length].i;
        const capCents = toCents(caps[idx]);
        if (floors[idx] + 1 <= capCents) {
            floors[idx] += 1;
            assigned += 1;
        }
        cursor += 1;
    }

    for (let i = 0; i < floors.length; i++) {
        result[i] = floors[i] / CENT;
    }
    return result;
};

module.exports = { round2, toCents, allocateProportional };
