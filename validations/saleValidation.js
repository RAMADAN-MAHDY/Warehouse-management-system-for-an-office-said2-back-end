const Joi = require('joi');
const { wholeQty } = require('../utils/quantityRules');

const saleSchema = Joi.object({
    modelNumber: Joi.string().trim().max(1000).required().messages({
        'string.empty': 'Model number is required',
        'string.max': 'Model number cannot exceed 1000 characters'
    }),
    name: Joi.string().trim().max(50).required().messages({
        'string.empty': 'Item name is required',
        'string.max': 'Item name cannot exceed 200 characters'
    }),
    quantity: wholeQty(Joi.number().greater(0).max(1000000)).required().messages({
        'number.base': 'Quantity must be a number',
        'number.greater': 'الكمية يجب أن تكون أكبر من صفر',
        'number.min': 'Quantity cannot be negative',
        'number.max': 'Quantity cannot exceed 1,000,000'
    }),
    price: Joi.number().min(0).max(10000000).required().messages({
        'number.base': 'Price must be a number',
        'number.min': 'Price cannot be negative',
        'number.max': 'Price cannot exceed 10,000,000'
    }),
    sellerName: Joi.string().trim().max(50).allow('').optional(),
    clientName: Joi.string().trim().max(100).allow('').optional(),
    representativeId: Joi.string().trim().allow('', null).optional(),
    clientId: Joi.string().trim().allow('', null).optional(),
    total: Joi.number().min(0).max(100000000).optional(),
    paidAmount: Joi.number().min(0).max(100000000).optional().default(0),
    // صندوق الخزينة اللي الدفعة الأولى بتتحصل فيه (إلزامي وقت الإنشاء لو فيه دفعة)
    accountId: Joi.string().trim().hex().length(24).allow('', null).optional()
});

const bulkDeleteSchema = Joi.object({
    ids: Joi.array().items(Joi.string().required()).min(1).required().messages({
        'array.min': 'Please provide at least one ID for deletion'
    })
});

const updateSaleSchema = Joi.object({
    quantity: wholeQty(Joi.number().min(0).max(1000000)).required().messages({
        'number.base': 'Quantity must be a number',
        'number.min': 'Quantity cannot be negative',
        'number.max': 'Quantity cannot exceed 1,000,000'
    }),
    price: Joi.number().min(0).max(10000000).required().messages({
        'number.base': 'Price must be a number',
        'number.min': 'Price cannot be negative',
        'number.max': 'Price cannot exceed 10,000,000'
    }),
    sellerName: Joi.string().trim().max(50).allow('').optional(),
    clientName: Joi.string().trim().max(100).allow('').optional(),
    representativeId: Joi.string().trim().allow('', null).optional(),
    clientId: Joi.string().trim().allow('', null).optional(),
    total: Joi.number().min(0).max(100000000).optional(),
    paidAmount: Joi.number().min(0).max(100000000).optional(),
    reason: Joi.string().trim().max(500).allow('', null).optional()
});

const addSaleInvoicePaymentSchema = Joi.object({
    amount: Joi.number().greater(0).max(100000000).required().messages({
        'number.base': 'المبلغ يجب أن يكون رقمًا',
        'number.greater': 'المبلغ يجب أن يكون أكبر من صفر'
    }),
    method: Joi.string().valid('cash', 'bank_transfer', 'cheque', 'other').optional(),
    referenceNumber: Joi.string().trim().max(100).allow('', null).optional(),
    note: Joi.string().trim().max(500).allow('', null).optional(),
    // صندوق الخزينة إلزامي: من غيره الفلوس بتتسجل كأنها اتحصّلت ومش بتدخل الخزينة
    accountId: Joi.string().trim().hex().length(24).label('الصندوق').required().messages({
        'string.empty': 'لازم تحدد الصندوق اللي الدفعة تدخله',
        'string.hex': 'الصندوق غير صالح',
        'string.length': 'الصندوق غير صالح',
        'any.required': 'لازم تحدد الصندوق اللي الدفعة تدخله'
    }),
    date: Joi.date().optional()
});

const addSaleGroupSchema = Joi.object({
    items: Joi.array()
        .min(1)
        .items(
            Joi.object({
                modelNumber: Joi.string().trim().max(1000).required(),
                name: Joi.string().trim().max(200).required(),
                quantity: wholeQty(Joi.number().greater(0).max(1000000)).required(),
                price: Joi.number().min(0).max(10000000).required()
            })
        )
        .required(),
    sellerName: Joi.string().trim().max(50).allow('').optional(),
    clientName: Joi.string().trim().max(100).allow('').optional(),
    representativeId: Joi.string().trim().allow('', null).optional(),
    clientId: Joi.string().trim().allow('', null).optional(),
    paidAmount: Joi.number().min(0).max(100000000).optional().default(0),
    accountId: Joi.string().trim().hex().length(24).allow('', null).optional()
});

const addGroupPaymentSchema = addSaleInvoicePaymentSchema;

module.exports = {
    saleSchema,
    updateSaleSchema,
    bulkDeleteSchema,
    addSaleInvoicePaymentSchema,
    addSaleGroupSchema,
    addGroupPaymentSchema
};
