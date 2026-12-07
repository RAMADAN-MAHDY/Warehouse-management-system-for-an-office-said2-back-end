const Joi = require('joi');

// إنشاء صندوق / حساب بنكي
const accountCreateSchema = Joi.object({
    name: Joi.string().trim().min(2).max(100).required(),
    type: Joi.string().valid('cash', 'bank').optional(),
    openingBalance: Joi.number().optional(),
    note: Joi.string().trim().max(300).allow('', null).optional(),
});

const accountUpdateSchema = Joi.object({
    name: Joi.string().trim().min(2).max(100).optional(),
    type: Joi.string().valid('cash', 'bank').optional(),
    openingBalance: Joi.number().optional(),
    note: Joi.string().trim().max(300).allow('', null).optional(),
});

// حركة خزينة يدوية
const entryCreateSchema = Joi.object({
    accountId: Joi.string().trim().required(),
    direction: Joi.string().valid('in', 'out').required(),
    amount: Joi.number().positive().required(),
    method: Joi.string().valid('cash', 'bank_transfer', 'cheque', 'other').optional(),
    date: Joi.date().optional(),
    description: Joi.string().trim().min(2).max(300).required(),
    clientId: Joi.string().trim().allow('', null).optional(),
    supplierId: Joi.string().trim().allow('', null).optional(),
});

// تحويل بين صندوقين
const transferSchema = Joi.object({
    fromAccountId: Joi.string().trim().required(),
    toAccountId: Joi.string().trim().required(),
    amount: Joi.number().positive().required(),
    date: Joi.date().optional(),
    description: Joi.string().trim().max(300).allow('', null).optional(),
});

// سبب الإلغاء مطلوب
const voidSchema = Joi.object({
    reason: Joi.string().trim().min(2).max(300).required(),
});

module.exports = {
    accountCreateSchema,
    accountUpdateSchema,
    entryCreateSchema,
    transferSchema,
    voidSchema,
};
