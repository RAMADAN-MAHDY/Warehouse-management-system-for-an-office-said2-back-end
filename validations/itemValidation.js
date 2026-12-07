const Joi = require('joi');
const { wholeQty } = require('../utils/quantityRules');

const itemCreateSchema = Joi.object({
    modelNumber: Joi.string().trim().max(1000).required().messages({
        'string.empty': 'رقم الموديل مطلوب',
        'string.max': 'رقم الموديل لا يمكن أن يتجاوز 1000 حرف',
        'any.required': 'رقم الموديل مطلوب'
    }),
    name: Joi.string().trim().max(50).required().messages({
        'string.empty': 'اسم الصنف مطلوب',
        'string.max': 'اسم الصنف لا يمكن أن يتجاوز 50 حرفاً',
        'any.required': 'اسم الصنف مطلوب'
    }),
    // اختيارية: لو مااتكتبتش الصنف بيتضاف بصفر، ولو أكبر من صفر بتتسجل كتسوية «رصيد افتتاحي»
    quantity: wholeQty(Joi.number().min(0).max(1000000)).default(0).optional().messages({
        'number.base': 'الكمية يجب أن تكون رقماً',
        'number.min': 'الكمية لا يمكن أن تكون سالبة',
        'number.max': 'الكمية لا يمكن أن تتجاوز 1,000,000'
    }),
    price: Joi.number().min(0).max(10000000).required().messages({
        'number.base': 'السعر يجب أن يكون رقماً',
        'number.min': 'السعر لا يمكن أن يكون سالباً',
        'number.max': 'السعر لا يمكن أن يتجاوز 10,000,000',
        'any.required': 'السعر مطلوب'
    }),
    costPrice: Joi.number().min(0).max(10000000).required().messages({
        'number.base': 'سعر التكلفة يجب أن يكون رقماً',
        'number.min': 'سعر التكلفة لا يمكن أن يكون سالباً',
        'number.max': 'سعر التكلفة لا يمكن أن يتجاوز 10,000,000',
        'any.required': 'سعر التكلفة مطلوب'
    }),
    minQuantity: Joi.number().min(0).max(1000000).default(5).optional().messages({
        'number.base': 'حد التنبيه يجب أن يكون رقماً',
        'number.min': 'حد التنبيه لا يمكن أن يكون سالباً',
        'number.max': 'حد التنبيه لا يمكن أن يتجاوز 1,000,000'
    }),
    category: Joi.string().trim().max(100).allow('').optional().messages({
        'string.max': 'الفئة لا يمكن أن تتجاوز 100 حرف'
    }),
    customer: Joi.string().trim().max(200).required().messages({
        'string.empty': 'اسم العميل مطلوب',
        'string.max': 'اسم العميل لا يمكن أن يتجاوز 200 حرف',
        'any.required': 'اسم العميل مطلوب'
    })
});

const itemUpdateSchema = Joi.object({
    modelNumber: Joi.string().trim().max(1000).optional().messages({
        'string.empty': 'رقم الموديل مطلوب',
        'string.max': 'رقم الموديل لا يمكن أن يتجاوز 1000 حرف'
    }),
    name: Joi.string().trim().max(50).optional().messages({
        'string.empty': 'اسم الصنف مطلوب',
        'string.max': 'اسم الصنف لا يمكن أن يتجاوز 50 حرفاً'
    }),
    quantity: wholeQty(Joi.number().min(0).max(1000000)).optional().messages({
        'number.base': 'الكمية يجب أن تكون رقماً',
        'number.min': 'الكمية لا يمكن أن تكون سالبة',
        'number.max': 'الكمية لا يمكن أن تتجاوز 1,000,000'
    }),
    price: Joi.number().min(0).max(10000000).optional().messages({
        'number.base': 'السعر يجب أن يكون رقماً',
        'number.min': 'السعر لا يمكن أن يكون سالباً',
        'number.max': 'السعر لا يمكن أن يتجاوز 10,000,000'
    }),
    costPrice: Joi.number().min(0).max(10000000).optional().messages({
        'number.base': 'سعر التكلفة يجب أن يكون رقماً',
        'number.min': 'سعر التكلفة لا يمكن أن يكون سالباً',
        'number.max': 'سعر التكلفة لا يمكن أن يتجاوز 10,000,000'
    }),
    minQuantity: Joi.number().min(0).max(1000000).optional().messages({
        'number.base': 'حد التنبيه يجب أن يكون رقماً',
        'number.min': 'حد التنبيه لا يمكن أن يكون سالباً',
        'number.max': 'حد التنبيه لا يمكن أن يتجاوز 1,000,000'
    }),
    category: Joi.string().trim().max(100).allow('').optional().messages({
        'string.max': 'الفئة لا يمكن أن تتجاوز 100 حرف'
    }),
    customer: Joi.string().trim().max(200).optional().messages({
        'string.empty': 'اسم العميل مطلوب',
        'string.max': 'اسم العميل لا يمكن أن يتجاوز 200 حرف'
    })
}).min(1);

const expenseSchema = Joi.object({
    description: Joi.string().trim().required().messages({
        'string.empty': 'الوصف مطلوب',
        'any.required': 'الوصف مطلوب'
    }),
    amount: Joi.number().min(0).required().messages({
        'number.base': 'المبلغ يجب أن يكون رقماً',
        'number.min': 'المبلغ لا يمكن أن يكون سالباً',
        'any.required': 'المبلغ مطلوب'
    })
});

module.exports = {
    itemCreateSchema,
    itemUpdateSchema,
    expenseSchema
};
