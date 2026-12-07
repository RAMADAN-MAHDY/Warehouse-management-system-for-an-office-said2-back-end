const Joi = require('joi');
const { wholeQty } = require('../utils/quantityRules');

const purchaseInvoiceCreateSchema = Joi.object({
    invoiceNumber: Joi.string().trim().max(100).optional(),
    supplierId: Joi.string().trim().required().messages({
        'string.empty': 'Supplier is required'
    }),
    date: Joi.date().optional(),
    tax: Joi.number().min(0).max(100000000).optional().default(0),
    discount: Joi.number().min(0).max(100000000).optional().default(0),
    paidAmount: Joi.number().min(0).max(100000000).optional().default(0),
    // صندوق الخزينة اللي الدفعة الأولى بتتصرف منه (إلزامي وقت الإنشاء لو فيه دفعة)
    accountId: Joi.string().trim().hex().length(24).allow('', null).optional(),
    items: Joi.array()
        .min(1)
        .items(
            Joi.object({
                itemId: Joi.string().trim().required(),
                qty: wholeQty(Joi.number().greater(0).max(100000000)).required(),
                unitCost: Joi.number().min(0).max(100000000).required(),
            })
        )
        .required()
});

const purchaseInvoiceUpdateSchema = Joi.object({
    invoiceNumber: Joi.string().trim().max(100).optional(),
    supplierId: Joi.string().trim().optional(),
    date: Joi.date().optional(),
    tax: Joi.number().min(0).max(100000000).optional(),
    discount: Joi.number().min(0).max(100000000).optional(),
    items: Joi.array()
        .min(1)
        .items(
            Joi.object({
                itemId: Joi.string().trim().required(),
                qty: wholeQty(Joi.number().greater(0).max(100000000)).required(),
                unitCost: Joi.number().min(0).max(100000000).required(),
            })
        )
        .optional()
});

module.exports = { purchaseInvoiceCreateSchema, purchaseInvoiceUpdateSchema };
