const Joi = require('joi');

const registerSchema = Joi.object({
    username: Joi.string().trim().min(3).max(30).required().messages({
        'string.empty': 'اسم المستخدم مطلوب',
        'string.min': 'اسم المستخدم يجب أن يكون 3 أحرف على الأقل',
        'string.max': 'اسم المستخدم لا يمكن أن يتجاوز 30 حرفاً',
        'any.required': 'اسم المستخدم مطلوب'
    }),
    password: Joi.string().min(6).max(120).required().messages({
        'string.empty': 'كلمة المرور مطلوبة',
        'string.min': 'كلمة المرور يجب أن تكون 6 أحرف على الأقل',
        'any.required': 'كلمة المرور مطلوبة'
    }),
    companyName: Joi.string().trim().max(100).allow('').default('').messages({
        'string.max': 'اسم الشركة لا يمكن أن يتجاوز 100 حرف'
    }),
    email: Joi.string().trim().lowercase().email({ tlds: false }).max(120).required().messages({
        'any.required': 'الإيميل مطلوب',
        'string.empty': 'الإيميل مطلوب',
        'string.email': 'اكتب إيميل صحيح',
        'string.max': 'الإيميل طويل جداً'
    })
});

const loginSchema = Joi.object({
    username: Joi.string().trim().required().messages({
        'string.empty': 'اسم المستخدم مطلوب',
        'any.required': 'اسم المستخدم مطلوب'
    }),
    password: Joi.string().required().messages({
        'string.empty': 'كلمة المرور مطلوبة',
        'any.required': 'كلمة المرور مطلوبة'
    })
});

module.exports = {
    registerSchema,
    loginSchema
};
