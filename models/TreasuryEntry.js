const mongoose = require('mongoose');

/**
 * حركة خزينة: قبض أو صرف أو طرف من تحويل بين صندوقين.
 * الحركة ممكن تكون مربوطة بمستند (فاتورة بيع / دفعة مشتريات / مصروف)
 * أو حركة يدوية مستقلة. الحركة المرتبطة بمستند ما تتعدلش، بتتلغي من المستند نفسه.
 */
const treasuryEntrySchema = new mongoose.Schema(
    {
        customerId: {
            type: String,
            required: true,
            index: true,
        },
        accountId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'TreasuryAccount',
            required: true,
            index: true,
        },
        direction: {
            type: String,
            enum: ['in', 'out'],
            required: true,
            index: true,
        },
        amount: {
            type: Number,
            required: true,
            min: 0.01,
        },
        method: {
            type: String,
            enum: ['cash', 'bank_transfer', 'cheque', 'other', 'transfer'],
            default: 'cash',
            index: true,
        },
        date: {
            type: Date,
            default: Date.now,
            index: true,
        },
        description: {
            type: String,
            required: true,
            trim: true,
            maxlength: 300,
        },
        // نوع المستند اللي الحركة مربوطة بيه
        referenceType: {
            type: String,
            enum: [
                'manual',
                'transfer',
                'sale_invoice',
                'sale_invoice_group',
                'sale_return',
                'purchase_invoice_payment',
                'expense',
            ],
            default: 'manual',
            index: true,
        },
        // معرّف المستند (نص عشان يشتغل مع الـObjectId والـgroupId)
        referenceId: {
            type: String,
            default: null,
            index: true,
        },
        // المستند الأب: حركة المرتجع بتربط بالفاتورة الأصلية هنا
        relatedReferenceId: {
            type: String,
            default: null,
            index: true,
        },
        // وصف مقروء للمستند يظهر في الجدول
        referenceLabel: {
            type: String,
            trim: true,
            maxlength: 150,
            default: null,
        },
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Client',
            default: null,
        },
        supplierId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Supplier',
            default: null,
        },
        // التحويل بين صندوقين بيتسجل حركتين بنفس الرقم ده
        transferGroupId: {
            type: String,
            default: null,
            index: true,
        },
        status: {
            type: String,
            enum: ['active', 'voided'],
            default: 'active',
            index: true,
        },
        voidedAt: {
            type: Date,
            default: null,
        },
        voidedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        voidReason: {
            type: String,
            trim: true,
            maxlength: 300,
            default: null,
        },
        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
    },
    { timestamps: true }
);

treasuryEntrySchema.index({ customerId: 1, date: -1 });
treasuryEntrySchema.index({ customerId: 1, accountId: 1, date: -1 });
treasuryEntrySchema.index({ customerId: 1, referenceType: 1, referenceId: 1 });

module.exports = mongoose.model('TreasuryEntry', treasuryEntrySchema);
