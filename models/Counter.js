const mongoose = require('mongoose');

// عدّاد ذري لكل شركة (بيتستخدم في ترقيم فواتير البيع)
const counterSchema = new mongoose.Schema({
    customerId: { type: String, required: true },
    key: { type: String, required: true },
    seq: { type: Number, default: 0 },
}, { timestamps: true });

counterSchema.index({ customerId: 1, key: 1 }, { unique: true });

module.exports = mongoose.model('Counter', counterSchema);
