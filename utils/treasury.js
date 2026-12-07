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

module.exports = { recordTreasuryEntrySafe, voidEntriesByReferenceSafe };
