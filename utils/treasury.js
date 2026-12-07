const mongoose = require('mongoose');
const TreasuryAccount = require('../models/TreasuryAccount');
const TreasuryEntry = require('../models/TreasuryEntry');
const { round2 } = require('./money');

/**
 * تسجيل حركة خزينة من داخل عملية موجودة (دفعة فاتورة، مصروف...).
 * - لو مفيش صندوق مختار بترجع null وما بيعملش أي حاجة (توافق للخلف: النظام شغال زي ما هو).
 * - أي خطأ هنا ما بيكسرش العملية الأصلية، بيتسجل في اللوج بس.
 */
const recordTreasuryEntrySafe = async ({
    customerId,
    accountId,
    direction,
    amount,
    method = 'cash',
    date,
    description,
    referenceType = 'manual',
    referenceId = null,
    referenceLabel = null,
    clientId = null,
    supplierId = null,
    createdBy = null,
}) => {
    try {
        const value = round2(amount);
        if (!accountId || !value || value <= 0) return null;

        if (!mongoose.Types.ObjectId.isValid(String(accountId))) {
            console.warn('treasury: accountId غير صالح، الحركة اتخطت');
            return null;
        }

        const account = await TreasuryAccount.findOne({
            _id: accountId,
            customerId,
            isActive: true,
        }).lean();

        if (!account) {
            console.warn('treasury: الصندوق غير موجود أو مقفول، الحركة اتخطت');
            return null;
        }

        return await TreasuryEntry.create({
            customerId,
            accountId: account._id,
            direction,
            amount: value,
            method,
            date: date ? new Date(date) : new Date(),
            description: String(description || 'حركة خزينة').slice(0, 300),
            referenceType,
            referenceId: referenceId ? String(referenceId) : null,
            referenceLabel: referenceLabel ? String(referenceLabel).slice(0, 150) : null,
            clientId: clientId || null,
            supplierId: supplierId || null,
            createdBy: createdBy || null,
        });
    } catch (error) {
        console.warn('treasury hook error:', error.message);
        return null;
    }
};

/**
 * إلغاء كل الحركات المرتبطة بمستند معيّن (مثلاً لما مصروف يتعدل أو يتشال).
 * ما بترميش خطأ لو مفيش حركات.
 */
const voidEntriesByReferenceSafe = async ({
    customerId,
    referenceType,
    referenceId,
    voidedBy = null,
    reason = null,
}) => {
    try {
        if (!referenceId) return 0;
        const result = await TreasuryEntry.updateMany(
            {
                customerId,
                referenceType,
                referenceId: String(referenceId),
                status: 'active',
            },
            {
                $set: {
                    status: 'voided',
                    voidedAt: new Date(),
                    voidedBy: voidedBy || null,
                    voidReason: reason ? String(reason).slice(0, 300) : 'إلغاء تلقائي مع تعديل المستند',
                },
            }
        );
        return result.modifiedCount || 0;
    } catch (error) {
        console.warn('treasury void hook error:', error.message);
        return 0;
    }
};

/**
 * رد كاش المرتجع من نفس الصندوق اللي اتحصل فيه.
 * القواعد:
 * - الفاتورة الآجلة (مفيش محصّل): مفيش حركة خزينة خالص، المرتجع بينزل من المتبقي على العميل.
 * - فاتورة مدفوعة جزئياً: المرتجع بينزل من المتبقي على العميل الأول، واللي يزيد عن المتبقي هو اللي يترد كاش.
 * - مفيش رد أكتر من المحصّل فعلاً، ومفيش رد مرتين لنفس الكمية (بنطرح المرتجعات السابقة).
 * - التوزيع على الصناديق بنسبة اللي اتحصل في كل صندوق.
 */
const refundTreasuryForSaleReturn = async ({
    customerId,
    sale,
    returnId,
    refundAmount,
    userId = null,
}) => {
    try {
        const paid = round2(Number(sale.paidAmount || 0));
        if (paid <= 0) return [];

        const total = round2(Number(sale.total || 0));
        const returnedAmount = round2(Number(sale.returnedAmount || 0)); // شامل المرتجع الحالي
        const netTotalBefore = round2(total - returnedAmount + round2(Number(refundAmount || 0)));
        const outstandingBefore = Math.max(0, round2(netTotalBefore - paid));

        let cashRefund = Math.max(0, round2(round2(Number(refundAmount || 0)) - outstandingBefore));
        if (cashRefund <= 0) return [];

        // التحصيلات الفعلية على الفاتورة
        const collectedEntries = await TreasuryEntry.find({
            customerId,
            referenceType: 'sale_invoice',
            referenceId: String(sale._id),
            direction: 'in',
            status: 'active',
        }).lean();

        const collected = round2(collectedEntries.reduce((sum, e) => sum + Number(e.amount || 0), 0));
        const previousRefunds = await TreasuryEntry.find({
            customerId,
            referenceType: 'sale_return',
            relatedReferenceId: String(sale._id),
            direction: 'out',
            status: 'active',
        }).lean();
        const refundedSoFar = round2(previousRefunds.reduce((sum, e) => sum + Number(e.amount || 0), 0));

        // مفيش رد أكتر من اللي اتخصم فعلاً من الكاش
        const refundableCap = round2(Math.min(collected || paid, paid) - refundedSoFar);
        cashRefund = round2(Math.min(cashRefund, Math.max(0, refundableCap)));
        if (cashRefund <= 0) return [];

        const invoiceLabel = sale.invoiceNumber ? `#${sale.invoiceNumber}` : '';
        const description = `مرتجع فاتورة بيع${invoiceLabel ? ' ' + invoiceLabel : ''}`;

        // لو مفيش تحصيل مربوط بصندوق (دفعة من غير صندوق): نستخدم أول صندوق كاش مفتوح
        let buckets = collectedEntries
            .filter((e) => e.accountId)
            .map((e) => ({ accountId: e.accountId, method: e.method || 'cash', amount: Number(e.amount || 0) }));

        if (buckets.length === 0) {
            const fallback = await TreasuryAccount.findOne({ customerId, type: 'cash', isActive: true })
                .sort({ createdAt: 1 })
                .lean();
            if (!fallback) return [];
            buckets = [{ accountId: fallback._id, method: 'cash', amount: paid }];
        }

        const bucketTotal = buckets.reduce((sum, b) => sum + b.amount, 0) || 1;
        const created = [];
        let remaining = cashRefund;
        for (let i = 0; i < buckets.length; i++) {
            const b = buckets[i];
            const share = i === buckets.length - 1
                ? remaining
                : round2(cashRefund * (b.amount / bucketTotal));
            if (share <= 0) continue;
            remaining = round2(remaining - share);
            const entry = await TreasuryEntry.create({
                customerId,
                accountId: b.accountId,
                direction: 'out',
                amount: share,
                method: b.method || 'cash',
                date: new Date(),
                description,
                referenceType: 'sale_return',
                referenceId: String(returnId),
                relatedReferenceId: String(sale._id),
                referenceLabel: `فاتورة بيع${invoiceLabel ? ' ' + invoiceLabel : ''}`,
                clientId: sale.clientId || null,
                createdBy: userId || null,
            });
            created.push(entry);
            if (remaining <= 0) break;
        }
        return created;
    } catch (error) {
        // ما نكسرش المرتجع لو الخزينة فيها مشكلة، بس نسجلها
        console.warn('treasury refund hook error:', error.message);
        return [];
    }
};

module.exports = { recordTreasuryEntrySafe, voidEntriesByReferenceSafe, refundTreasuryForSaleReturn };
