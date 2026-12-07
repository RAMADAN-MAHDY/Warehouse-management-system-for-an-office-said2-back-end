const Counter = require('../models/Counter');
const SaleInvoice = require('../models/SaleInvoice');

const COUNTER_KEY = 'saleInvoice';

/**
 * رقم الفاتورة المسلسل لكل شركة على حدة.
 * العدّاد بيتزوّد بـ$inc جوه عملية ذرية واحدة، فمستحيل رقمين ياخدوا نفس القيمة.
 */
const nextSaleInvoiceNumber = async (customerId, session = null) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            const query = Counter.findOneAndUpdate(
                { customerId, key: COUNTER_KEY },
                { $inc: { seq: 1 } },
                { new: true, upsert: true, setDefaultsOnInsert: true }
            );
            if (session) query.session(session);
            const doc = await query;
            return Number(doc.seq);
        } catch (error) {
            // اتنين طلبوا الرقم في نفس اللحظة والـupsert اتخانقوا على الفهرس الفريد — بنعيد
            if (error && Number(error.code) === 11000) continue;
            throw error;
        }
    }
    throw new Error('تعذر توليد رقم الفاتورة، جرّب تاني.');
};

// آخر رقم مستخدم للشركة (من العدّاد أو من الفواتير، الأكبر)
const currentSaleInvoiceNumber = async (customerId) => {
    const counter = await Counter.findOne({ customerId, key: COUNTER_KEY }).lean();
    const last = await SaleInvoice.findOne({ customerId, invoiceNumber: { $type: 'number' } })
        .sort({ invoiceNumber: -1 })
        .select('invoiceNumber')
        .lean();
    return Math.max(Number(counter?.seq || 0), Number(last?.invoiceNumber || 0));
};

module.exports = { nextSaleInvoiceNumber, currentSaleInvoiceNumber, COUNTER_KEY };
