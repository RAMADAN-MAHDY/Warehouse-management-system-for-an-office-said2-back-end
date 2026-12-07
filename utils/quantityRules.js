/**
 * قاعدة الكمية الموحدة: أي كمية لازم تكون عدد صحيح (مفيش وحدات قياس ولا كسور دلوقتي).
 * كل الـschemas والكنترولرز اللي بتاخد كمية بتستخدم الدوال دي من مكان واحد.
 */

// الرسالة اللي بتظهر لو الكمية فيها كسر (نفس أسلوب باقي رسائل التحقق)
const WHOLE_QTY_MESSAGE = 'الكمية: يجب أن تكون عدداً صحيحاً (بدون كسور)';

/**
 * يضيف شرط العدد الصحيح على حقل Joi رقمي.
 * مثال: wholeQty(Joi.number().greater(0)).required()
 */
const wholeQty = (numberSchema) => numberSchema.integer();

/** فحص قيمة مفردة (للأماكن اللي مفيهاش Joi زي المرتجع) */
const isWholeQuantity = (value) => Number.isInteger(Number(value));

module.exports = { WHOLE_QTY_MESSAGE, wholeQty, isWholeQuantity };
