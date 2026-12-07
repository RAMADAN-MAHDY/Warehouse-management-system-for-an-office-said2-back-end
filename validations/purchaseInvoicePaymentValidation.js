const Joi = require('joi');

const createPaymentSchema = Joi.object({
    amount: Joi.number()
        .positive()
        .required()
        .messages({
            'number.positive': 'Amount must be greater than 0',
            'any.required': 'Amount is required'
        }),
    method: Joi.string()
        .trim()
        .valid('cash', 'bank_transfer', 'cheque', 'other')
        .optional(),
    referenceNumber: Joi.string()
        .trim()
        .max(100)
        .optional(),
    note: Joi.string()
        .trim()
        .max(500)
        .optional(),
    date: Joi.date()
        .optional(),
    // صندوق الخزينة إلزامي: من غيره الفلوس بتتسجل كأنها اتدفعت ومش بتخرج من الخزينة
    accountId: Joi.string()
        .trim()
        .hex()
        .length(24)
        .label('الصندوق')
        .required()
        .messages({
            'string.empty': 'لازم تحدد الصندوق اللي الدفعة تخرج منه',
            'any.required': 'لازم تحدد الصندوق اللي الدفعة تخرج منه'
        })
});

module.exports = { createPaymentSchema };
