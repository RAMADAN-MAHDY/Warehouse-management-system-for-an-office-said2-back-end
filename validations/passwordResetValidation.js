const Joi = require('joi');

const forgotPasswordSchema = Joi.object({
    email: Joi.string().trim().lowercase().email({ tlds: false }).max(120).required().messages({
        'string.empty': 'الإيميل مطلوب',
        'string.email': 'اكتب إيميل صحيح',
        'any.required': 'الإيميل مطلوب',
    }),
});

const resetPasswordSchema = Joi.object({
    token: Joi.string().trim().hex().length(64).required().messages({
        'string.empty': 'اللينك غير صالح',
        'string.hex': 'اللينك غير صالح',
        'string.length': 'اللينك غير صالح',
        'any.required': 'اللينك غير صالح',
    }),
    password: Joi.string().min(6).max(120).required().messages({
        'string.empty': 'كلمة المرور الجديدة مطلوبة',
        'string.min': 'كلمة المرور يجب أن تكون 6 أحرف على الأقل',
        'any.required': 'كلمة المرور الجديدة مطلوبة',
    }),
});

module.exports = { forgotPasswordSchema, resetPasswordSchema };
