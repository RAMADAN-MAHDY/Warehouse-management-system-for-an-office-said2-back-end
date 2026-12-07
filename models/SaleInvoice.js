const mongoose = require('mongoose');
const { round2 } = require('../utils/money');

const saleInvoiceSchema = new mongoose.Schema({
    customerId: {
        type: String,
        required: true,
        index: true,
    },
    modelNumber: { type: String, required: true },
    name: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1 },
    price: { type: Number, required: true, min: 0 },
    costPrice: { type: Number, required: true, min: 0, default: 0 }, // إضافة سعر التكلفة
    totalCost: { type: Number, required: true, min: 0, default: 0 }, // إجمالي تكلفة الفاتورة (COGS) الثابت عند الإنشاء
    total: { type: Number, required: true },
    paidAmount: { type: Number, default: 0, min: 0 },
    // الكمية المرتجعة من هذا السطر (لا تتعدى الكمية المباعة)
    returnedQuantity: { type: Number, default: 0, min: 0 },
    // قيمة المرتجعات على هذا السطر (سعر البيع × الكمية المرتجعة)
    returnedAmount: { type: Number, default: 0, min: 0 },
    paymentStatus: {
        type: String,
        enum: ['paid', 'partial', 'unpaid'],
        default: 'unpaid'
    },
    createdAt: { type: Date, default: Date.now },
    sellerName: { type: String, required: false },
    clientName: { type: String, required: false, trim: true },
    clientId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Client',
        required: false,
        index: true,
    },
    representativeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Representative',
        required: false,
        index: true,
    },
    invoiceGroupId: {
        type: String,
        index: true,
        default: null,
    },
    // رقم الفاتورة المسلسل لكل شركة (بيتولّد من عدّاد ذري وقت الإنشاء)
    invoiceNumber: {
        type: Number,
        default: null,
    },
}, { timestamps: true });

saleInvoiceSchema.index({ customerId: 1, createdAt: -1 });

// رقم الفاتورة ما يتكررش جوه نفس الشركة (partial عشان الفواتير القديمة اللي لسه من غير رقم)
saleInvoiceSchema.index(
    { customerId: 1, invoiceNumber: 1 },
    { unique: true, partialFilterExpression: { invoiceNumber: { $type: 'number' } } }
);

// إجمالي السطر بعد خصم المرتجعات
saleInvoiceSchema.virtual('netTotal').get(function () {
    return round2(Number(this.total || 0) - Number(this.returnedAmount || 0));
});

// المتبقي على السطر = الإجمالي - المدفوع - المرتجع
saleInvoiceSchema.virtual('remainingAmount').get(function () {
    return round2(
        Number(this.total || 0) - Number(this.paidAmount || 0) - Number(this.returnedAmount || 0)
    );
});

saleInvoiceSchema.set('toJSON', { virtuals: true });
saleInvoiceSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('SaleInvoice', saleInvoiceSchema);
