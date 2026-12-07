const mongoose = require('mongoose');

/**
 * حسابات الخزينة: كل شركة ليها صناديق كاش وحسابات بنكية.
 * الرصيد مش متخزن هنا، بيتحسب من الحركات (رصيد افتتاحي + مقبوضات - مدفوعات)
 * عشان ما يحصلش فرق بين الخزينة والحركات المسجلة.
 */
const treasuryAccountSchema = new mongoose.Schema(
    {
        customerId: {
            type: String,
            required: true,
            index: true,
        },
        name: {
            type: String,
            required: true,
            trim: true,
            maxlength: 100,
        },
        type: {
            type: String,
            enum: ['cash', 'bank'],
            default: 'cash',
            index: true,
        },
        // رصيد أول المدة اللي الشركة بتدخله بنفسها لما تبدأ تستخدم الخزينة
        openingBalance: {
            type: Number,
            default: 0,
        },
        note: {
            type: String,
            trim: true,
            maxlength: 300,
            default: null,
        },
        isActive: {
            type: Boolean,
            default: true,
            index: true,
        },
        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
    },
    { timestamps: true }
);

// اسم الصندوق ما يتكررش جوه نفس الشركة
treasuryAccountSchema.index({ customerId: 1, name: 1 }, { unique: true });

module.exports = mongoose.model('TreasuryAccount', treasuryAccountSchema);
