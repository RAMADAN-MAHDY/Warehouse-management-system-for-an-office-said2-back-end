const mongoose = require('mongoose');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const Supplier = require('../models/Supplier');
const Item = require('../models/Item');
const StockMovement = require('../models/StockMovement');
const InvoiceFile = require('../models/InvoiceFile');
const exportExcel = require('../utils/exportExcel');
const PurchaseInvoicePayment = require('../models/PurchaseInvoicePayment');
const { computePaymentStatus } = require('../utils/paymentStatus');
const { recordTreasuryEntrySafe, voidEntriesByReferenceSafe } = require('../utils/treasury');
const { cleanSearch, containsRegex } = require('../utils/search');
const { withTransactionRetry } = require('../utils/retryTransaction');

const formatInvoiceNumber = () => {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const mi = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const rand = Math.random().toString(16).slice(2, 6).toUpperCase();
    return `PI-${yyyy}${mm}${dd}-${hh}${mi}${ss}-${rand}`;
};

const computeTotals = ({ items, tax = 0, discount = 0 }) => {
    const normalized = items.map((it) => {
        const qty = Number(it.qty);
        const unitCost = Number(it.unitCost);
        const lineTotal = qty * unitCost;
        return { ...it, qty, unitCost, lineTotal };
    });
    const subTotal = normalized.reduce((sum, it) => sum + it.lineTotal, 0);
    const grandTotal = subTotal + Number(tax || 0) - Number(discount || 0);
    return { items: normalized, subTotal, grandTotal };
};

const reverseWeightedAverage = ({ oldStock, oldAvgCost, qty, unitCost }) => {
    const newStock = oldStock - qty;
    if (newStock <= 0) return { newStock, newAvgCost: 0 };
    const newAvgCost = ((oldStock * oldAvgCost) - (qty * unitCost)) / newStock;
    return { newStock, newAvgCost: Math.max(0, newAvgCost) };
};

// الصندوق إلزامي وقت الإنشاء لو فيه دفعة أولى
const BOX_REQUIRED_PURCHASE_MSG = 'لازم تختار صندوق الخزينة اللي اتصرف منه المبلغ المدفوع';

// تسجيل حركة خزينة للدفعة الأولى عند إنشاء فاتورة المشتريات (مرتبطة بمعرّف الدفعة عشان الإلغاء يلغيها)
const recordInitialPurchasePaymentSafe = async (req, invoice, payment) => {
    if (!req.body.accountId || !payment) return;
    await recordTreasuryEntrySafe({
        customerId: req.customerId,
        accountId: req.body.accountId,
        direction: 'out',
        amount: Number(payment.amount || 0),
        method: 'cash',
        date: payment.date || invoice.date || new Date(),
        description: `سداد دفعة أولى عند إنشاء فاتورة مشتريات #${invoice.invoiceNumber}`,
        referenceType: 'purchase_invoice_payment',
        referenceId: payment._id,
        referenceLabel: `فاتورة مشتريات #${invoice.invoiceNumber}`,
        supplierId: invoice.supplierId,
        createdBy: req.user?._id || null,
    });
};

// إلغاء حركة الخزينة المرتبطة بكل دفعة على الفاتورة (الحركة مربوطة بمعرّف الدفعة)
const voidTreasuryForCancelledPurchase = async (customerId, invoiceId, userId) => {
    const payments = await PurchaseInvoicePayment.find({ customerId, invoiceId }).select('_id').lean();
    for (const payment of payments) {
        await voidEntriesByReferenceSafe({
            customerId,
            referenceType: 'purchase_invoice_payment',
            referenceId: payment._id,
            voidedBy: userId || null,
            reason: 'إلغاء فاتورة مشتريات',
        });
    }
};

exports.createPurchaseInvoice = async (req, res) => {
    const session = await mongoose.startSession();
    const runWithTransaction = async () => {
        session.startTransaction();
        const { supplierId, date, items, tax = 0, discount = 0, paidAmount = 0 } = req.body;
        const invoiceNumber = req.body.invoiceNumber || formatInvoiceNumber();

        if (!mongoose.Types.ObjectId.isValid(supplierId)) {
            return res.status(400).json({ status: false, message: 'المورد المختار غير صالح', data: null });
        }

        const supplier = await Supplier.findOne({ _id: supplierId, customerId: req.customerId }).session(session);
        if (!supplier) {
            return res.status(404).json({ status: false, message: 'المورد غير موجود', data: null });
        }

        const { items: normalizedItems, subTotal, grandTotal } = computeTotals({ items, tax, discount });
        if (grandTotal < 0) {
            return res.status(400).json({ status: false, message: 'إجمالي الفاتورة غير صحيح', data: null });
        }
        const finalPaidAmount = Number(paidAmount);
        if (finalPaidAmount > 0 && !req.body.accountId) {
            return res.status(400).json({ status: false, message: BOX_REQUIRED_PURCHASE_MSG, data: null });
        }
        if (finalPaidAmount > grandTotal) {
            return res.status(400).json({ status: false, message: 'المبلغ المدفوع أكبر من إجمالي الفاتورة', data: null });
        }
        const paymentStatus = computePaymentStatus(grandTotal, finalPaidAmount);

        const invoice = await PurchaseInvoice.create(
            [
                {
                    customerId: req.customerId,
                    invoiceNumber,
                    supplierId,
                    date: date ? new Date(date) : new Date(),
                    status: 'posted',
                    items: normalizedItems.map((it) => ({
                        itemId: it.itemId,
                        qty: it.qty,
                        unitCost: it.unitCost,
                        lineTotal: it.lineTotal,
                    })),
                    subTotal,
                    tax,
                    discount,
                    grandTotal,
                    paidAmount: finalPaidAmount,
                    paymentStatus,
                }
            ],
            { session }
        );

        const createdInvoice = invoice[0];

        for (const line of normalizedItems) {
            if (!mongoose.Types.ObjectId.isValid(line.itemId)) {
                await session.abortTransaction();
                return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
            }

            const item = await Item.findOne({ _id: line.itemId, customerId: req.customerId }).session(session);
            if (!item) {
                await session.abortTransaction();
                return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });
            }
            if (item.archived) {
                return res.status(400).json({ status: false, message: `الصنف (${item.name} - ${item.modelNumber}) مؤرشف، مش ممكن تستخدمه في عملية جديدة.`, data: null });
            }

            const oldTotalCost = Number(item.quantity) * Number(item.costPrice);
            const purchaseAmount = Number(line.qty) * Number(line.unitCost);
            const newQuantity = Number(item.quantity) + Number(line.qty);
            const newTotalCost = oldTotalCost + purchaseAmount;
            const newCostPrice = newQuantity > 0 ? newTotalCost / newQuantity : 0;

            item.quantity = newQuantity;
            item.costPrice = newCostPrice;
            await item.save({ session });

            await StockMovement.create(
                [
                    {
                        customerId: req.customerId,
                        itemId: item._id,
                        qty: Number(line.qty),
                        direction: 'IN',
                        reason: 'PURCHASE',
                        referenceType: 'PURCHASE_INVOICE',
                        referenceId: createdInvoice._id,
                        unitCost: Number(line.unitCost),
                        date: createdInvoice.date,
                    }
                ],
                { session }
            );
        }

        const remainingDebt = Number(grandTotal) - Number(paidAmount);
        if (remainingDebt !== 0) {
            await Supplier.updateOne(
                { _id: supplierId, customerId: req.customerId },
                { $inc: { balance: remainingDebt } },
                { session }
            );
        }

        let initialPaymentDoc = null;
        if (finalPaidAmount > 0) {
            const initialPayments = await PurchaseInvoicePayment.create(
                [
                    {
                        customerId: req.customerId,
                        invoiceId: createdInvoice._id,
                        supplierId,
                        amount: finalPaidAmount,
                        method: 'other',
                        note: 'دفعة أولى عند إنشاء الفاتورة',
                        date: createdInvoice.date,
                        createdBy: req.user._id,
                        status: 'active'
                    }
                ],
                { session }
            );
            initialPaymentDoc = initialPayments[0];
        }

        await session.commitTransaction();
        // حركة خزينة للدفعة الأولى في نفس الصندوق اللي اتصرف منه
        await recordInitialPurchasePaymentSafe(req, createdInvoice, initialPaymentDoc);
        return res.status(201).json({ status: true, message: 'تم إنشاء فاتورة الشراء', data: createdInvoice });
    };

    try {
        return await runWithTransaction();
    } catch (error) {
        const msg = String(error?.message || '');
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                session.endSession();
            } catch (_) {}
            return await exports.createPurchaseInvoiceNoTx(req, res);
        }
        try {
            await session.abortTransaction();
        } catch (_) {}
        return res.status(500).json({ status: false, message: error.message, data: null });
    } finally {
        try {
            session.endSession();
        } catch (_) {}
    }
};

exports.createPurchaseInvoiceNoTx = async (req, res) => {
    try {
        const { supplierId, date, items, tax = 0, discount = 0, paidAmount = 0 } = req.body;
        const invoiceNumber = req.body.invoiceNumber || formatInvoiceNumber();

        if (!mongoose.Types.ObjectId.isValid(supplierId)) {
            return res.status(400).json({ status: false, message: 'المورد المختار غير صالح', data: null });
        }

        const supplier = await Supplier.findOne({ _id: supplierId, customerId: req.customerId }).lean();
        if (!supplier) {
            return res.status(404).json({ status: false, message: 'المورد غير موجود', data: null });
        }

        const { items: normalizedItems, subTotal, grandTotal } = computeTotals({ items, tax, discount });
        if (grandTotal < 0) {
            return res.status(400).json({ status: false, message: 'إجمالي الفاتورة غير صحيح', data: null });
        }
        const finalPaidAmount = Number(paidAmount);
        if (finalPaidAmount > 0 && !req.body.accountId) {
            return res.status(400).json({ status: false, message: BOX_REQUIRED_PURCHASE_MSG, data: null });
        }
        if (finalPaidAmount > grandTotal) {
            return res.status(400).json({ status: false, message: 'المبلغ المدفوع أكبر من إجمالي الفاتورة', data: null });
        }
        const paymentStatus = computePaymentStatus(grandTotal, finalPaidAmount);

        const createdInvoice = await PurchaseInvoice.create({
            customerId: req.customerId,
            invoiceNumber,
            supplierId,
            date: date ? new Date(date) : new Date(),
            status: 'posted',
            items: normalizedItems.map((it) => ({
                itemId: it.itemId,
                qty: it.qty,
                unitCost: it.unitCost,
                lineTotal: it.lineTotal,
            })),
            subTotal,
            tax,
            discount,
            grandTotal,
            paidAmount: finalPaidAmount,
            paymentStatus,
        });

        for (const line of normalizedItems) {
            if (!mongoose.Types.ObjectId.isValid(line.itemId)) {
                return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
            }

            const item = await Item.findOne({ _id: line.itemId, customerId: req.customerId });
            if (!item) {
                return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });
            }
            if (item.archived) {
                return res.status(400).json({ status: false, message: `الصنف (${item.name} - ${item.modelNumber}) مؤرشف، مش ممكن تستخدمه في عملية جديدة.`, data: null });
            }

            const oldTotalCost = Number(item.quantity) * Number(item.costPrice);
            const purchaseAmount = Number(line.qty) * Number(line.unitCost);
            const newQuantity = Number(item.quantity) + Number(line.qty);
            const newTotalCost = oldTotalCost + purchaseAmount;
            const newCostPrice = newQuantity > 0 ? newTotalCost / newQuantity : 0;

            item.quantity = newQuantity;
            item.costPrice = newCostPrice;
            await item.save();

            await StockMovement.create({
                customerId: req.customerId,
                itemId: item._id,
                qty: Number(line.qty),
                direction: 'IN',
                reason: 'PURCHASE',
                referenceType: 'PURCHASE_INVOICE',
                referenceId: createdInvoice._id,
                unitCost: Number(line.unitCost),
                date: createdInvoice.date,
            });
        }

        const remainingDebt = Number(grandTotal) - Number(paidAmount);
        if (remainingDebt !== 0) {
            await Supplier.updateOne(
                { _id: supplierId, customerId: req.customerId },
                { $inc: { balance: remainingDebt } }
            );
        }

        let initialPaymentDocNoTx = null;
        if (finalPaidAmount > 0) {
            initialPaymentDocNoTx = await PurchaseInvoicePayment.create({
                customerId: req.customerId,
                invoiceId: createdInvoice._id,
                supplierId,
                amount: finalPaidAmount,
                method: 'other',
                note: 'دفعة أولى عند إنشاء الفاتورة',
                date: createdInvoice.date,
                createdBy: req.user._id,
                status: 'active'
            });
        }

        await recordInitialPurchasePaymentSafe(req, createdInvoice, initialPaymentDocNoTx);
        return res.status(201).json({ status: true, message: 'تم إنشاء فاتورة الشراء', data: createdInvoice });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.listPurchaseInvoices = async (req, res) => {
    try {
        const { page = 1, limit = 20 } = req.query;
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
        const filter = { customerId: req.customerId };

        const q = cleanSearch(req.query.search);
        if (q) {
            const rx = containsRegex(q);
            const suppliers = await Supplier.find({ customerId: req.customerId, name: rx })
                .select('_id')
                .limit(500)
                .lean();
            filter.$or = [
                { invoiceNumber: rx },
                { supplierId: { $in: suppliers.map((s) => s._id) } },
            ];
        }

        const [data, total] = await Promise.all([
            PurchaseInvoice.find(filter)
                .populate('supplierId')
                .sort({ date: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            PurchaseInvoice.countDocuments(filter)
        ]);

        res.status(200).json({
            status: true,
            message: 'فواتير الشراء',
            data,
            pagination: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages: Math.ceil(total / limitNum)
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getPurchaseInvoice = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'المعرّف غير صالح', data: null });
        }

        const doc = await PurchaseInvoice.findOne({ _id: id, customerId: req.customerId })
            .populate('supplierId')
            .populate('items.itemId')
            .lean();
        if (!doc) return res.status(404).json({ status: false, message: 'فاتورة الشراء غير موجودة', data: null });

        res.status(200).json({ status: true, message: 'فاتورة الشراء', data: doc });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.cancelPurchaseInvoice = async (req, res) => {
    const session = await mongoose.startSession();
    const runWithTransaction = async () => {
        session.startTransaction();
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'المعرّف غير صالح', data: null });
        }

        const invoice = await PurchaseInvoice.findOne({ _id: id, customerId: req.customerId }).session(session);
        if (!invoice) {
            return res.status(404).json({ status: false, message: 'فاتورة الشراء غير موجودة', data: null });
        }
        if (invoice.status === 'cancelled') {
            return res.status(400).json({ status: false, message: 'الفاتورة ملغاة بالفعل', data: null });
        }

        for (const line of invoice.items) {
            const hasLaterMovements = await StockMovement.exists({
                customerId: req.customerId,
                itemId: line.itemId,
                date: { $gt: invoice.date },
            }).session(session);
            if (hasLaterMovements) {
                await session.abortTransaction();
                return res.status(409).json({
                    status: false,
                    message: 'لا يمكن إلغاء الفاتورة لوجود حركات مخزون لاحقة على بعض الأصناف',
                    data: null
                });
            }
        }

        for (const line of invoice.items) {
            const item = await Item.findOne({ _id: line.itemId, customerId: req.customerId }).session(session);
            if (!item) {
                await session.abortTransaction();
                return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });
            }

            const oldStock = Number(item.quantity);
            const oldAvgCost = Number(item.costPrice);
            const qty = Number(line.qty);
            const unitCost = Number(line.unitCost);
            const { newStock, newAvgCost } = reverseWeightedAverage({ oldStock, oldAvgCost, qty, unitCost });

            if (newStock < 0) {
                await session.abortTransaction();
                return res.status(409).json({ status: false, message: 'لا يمكن إلغاء الفاتورة لأن المخزون سيصبح سالباً', data: null });
            }

            item.quantity = newStock;
            item.costPrice = newAvgCost;
            await item.save({ session });

            await StockMovement.create(
                [
                    {
                        customerId: req.customerId,
                        itemId: item._id,
                        qty,
                        direction: 'OUT',
                        reason: 'PURCHASE_CANCEL',
                        referenceType: 'PURCHASE_INVOICE',
                        referenceId: invoice._id,
                        unitCost,
                        date: new Date(),
                    }
                ],
                { session }
            );
        }

        const remainingDebt = Number(invoice.grandTotal) - Number(invoice.paidAmount);
        if (remainingDebt !== 0) {
            await Supplier.updateOne(
                { _id: invoice.supplierId, customerId: req.customerId },
                { $inc: { balance: -remainingDebt } },
                { session }
            );
        }

        invoice.status = 'cancelled';
        invoice.cancelledAt = new Date();
        invoice.cancelledBy = req.user?._id;
        await invoice.save({ session });

        await session.commitTransaction();

        // بعد نجاح الإلغاء: نلغي حركات الخزينة المرتبطة بدفعات الفاتورة عشان الكاش يرجع
        await voidTreasuryForCancelledPurchase(req.customerId, invoice._id, req.user?._id);

        return res.status(200).json({ status: true, message: 'تم إلغاء فاتورة الشراء', data: invoice });
    };

    try {
        return await runWithTransaction();
    } catch (error) {
        const msg = String(error?.message || '');
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                session.endSession();
            } catch (_) {}
            return await exports.cancelPurchaseInvoiceNoTx(req, res);
        }
        try {
            await session.abortTransaction();
        } catch (_) {}
        return res.status(500).json({ status: false, message: error.message, data: null });
    } finally {
        try {
            session.endSession();
        } catch (_) {}
    }
};

const EPS = 1e-9;

// يجمّع سطور الفاتورة حسب الصنف: الكمية الكلية وقيمة التكلفة الكلية
const sumByItem = (lines) => {
    const map = new Map();
    for (const line of lines) {
        const key = String(line.itemId?._id || line.itemId);
        const cur = map.get(key) || { qty: 0, value: 0 };
        cur.qty += Number(line.qty);
        cur.value += Number(line.qty) * Number(line.unitCost);
        map.set(key, cur);
    }
    return map;
};

/**
 * منطق تعديل فاتورة الشراء (مشترك بين النسخة اللي بـ transaction واللي من غيرها).
 * لو الأصناف اتغيرت: المخزون ومتوسط التكلفة بيتعدّلوا بفرق الكمية والقيمة، وبتتسجل حركة مخزون.
 * بنحسب كل التغييرات ونتحقق منها الأول، وبعدين نكتب، فلو التعديل مش ممكن بيترفض كله من غير ما يتغير حاجة.
 */
const updatePurchaseInvoiceCore = async (req, session) => {
    const opts = session ? { session } : {};
    const withSession = (query) => (session ? query.session(session) : query);
    const fail = (code, message) => ({ code, body: { status: false, message, data: null } });

    const { id } = req.params;
    const { supplierId, date, items, tax, discount } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) return fail(400, 'المعرّف غير صالح');

    const invoice = await withSession(PurchaseInvoice.findOne({ _id: id, customerId: req.customerId }));
    if (!invoice) return fail(404, 'فاتورة الشراء غير موجودة');
    if (invoice.status === 'cancelled') return fail(400, 'لا يمكن تعديل فاتورة ملغاة');

    let finalSupplierId = invoice.supplierId;
    if (supplierId !== undefined) {
        if (!mongoose.Types.ObjectId.isValid(supplierId)) return fail(400, 'المورد المختار غير صالح');
        const supplier = await withSession(Supplier.findOne({ _id: supplierId, customerId: req.customerId }));
        if (!supplier) return fail(404, 'المورد غير موجود');
        if (String(supplier._id) !== String(invoice.supplierId) && Number(invoice.paidAmount) > 0) {
            return fail(409, 'لا يمكن تغيير مورد فاتورة عليها دفعات مسددة');
        }
        finalSupplierId = supplier._id;
    }

    let finalItems = invoice.items;
    let finalSubTotal = invoice.subTotal;
    let finalGrandTotal = invoice.grandTotal;
    const finalTax = tax ?? invoice.tax;
    const finalDiscount = discount ?? invoice.discount;
    if (items !== undefined) {
        for (const line of items) {
            if (!mongoose.Types.ObjectId.isValid(line.itemId)) return fail(400, 'الصنف المختار غير صالح');
        }
        const computed = computeTotals({ items, tax: finalTax, discount: finalDiscount });
        finalItems = computed.items;
        finalSubTotal = computed.subTotal;
        finalGrandTotal = computed.grandTotal;
    } else if (tax !== undefined || discount !== undefined) {
        finalGrandTotal = finalSubTotal + Number(finalTax) - Number(finalDiscount);
    }
    if (finalGrandTotal < 0) return fail(400, 'إجمالي الفاتورة غير صحيح');

    // 1) نحسب أثر التعديل على المخزون ونتحقق منه قبل أي كتابة
    const stockPlan = [];
    if (items !== undefined) {
        const oldMap = sumByItem(invoice.items);
        const newMap = sumByItem(finalItems);
        const ids = new Set([...oldMap.keys(), ...newMap.keys()]);
        for (const key of ids) {
            const oldLine = oldMap.get(key) || { qty: 0, value: 0 };
            const newLine = newMap.get(key) || { qty: 0, value: 0 };
            const dQty = newLine.qty - oldLine.qty;
            const dValue = newLine.value - oldLine.value;
            if (Math.abs(dQty) < EPS && Math.abs(dValue) < EPS) continue;

            const item = await withSession(Item.findOne({ _id: key, customerId: req.customerId }));
            if (!item) return fail(404, 'الصنف غير موجود');

            const newQuantity = Number(item.quantity) + dQty;
            if (newQuantity < -EPS) {
                return fail(409, `لا يمكن تعديل الفاتورة: مخزون الصنف "${item.name}" سيصبح سالباً (المتاح حالياً ${item.quantity}). بعض الكمية اتباعت بالفعل.`);
            }
            const newValue = Number(item.quantity) * Number(item.costPrice) + dValue;
            const newCostPrice = newQuantity > EPS ? Math.max(0, newValue / newQuantity) : 0;
            const lineQty = newLine.qty || oldLine.qty;
            const lineValue = newLine.qty ? newLine.value : oldLine.value;
            stockPlan.push({
                item,
                newQuantity: Math.max(0, newQuantity),
                newCostPrice,
                dQty,
                unitCost: lineQty > 0 ? lineValue / lineQty : 0,
            });
        }
    }

    // 2) كتابة التغييرات
    for (const step of stockPlan) {
        step.item.quantity = step.newQuantity;
        step.item.costPrice = step.newCostPrice;
        await step.item.save(opts);
        if (Math.abs(step.dQty) >= EPS) {
            await StockMovement.create(
                [
                    {
                        customerId: req.customerId,
                        itemId: step.item._id,
                        qty: Math.abs(step.dQty),
                        direction: step.dQty > 0 ? 'IN' : 'OUT',
                        reason: 'PURCHASE_EDIT',
                        referenceType: 'PURCHASE_INVOICE',
                        referenceId: invoice._id,
                        unitCost: step.unitCost,
                        date: new Date(),
                    },
                ],
                opts
            );
        }
    }

    // رصيد المورد: الباقي على الفاتورة قبل وبعد التعديل (وينتقل للمورد الجديد لو اتغير)
    const paid = Number(invoice.paidAmount);
    const oldRemaining = Number(invoice.grandTotal) - paid;
    const newRemaining = finalGrandTotal - paid;
    if (String(finalSupplierId) !== String(invoice.supplierId)) {
        if (oldRemaining !== 0) {
            await Supplier.updateOne({ _id: invoice.supplierId, customerId: req.customerId }, { $inc: { balance: -oldRemaining } }, opts);
        }
        if (newRemaining !== 0) {
            await Supplier.updateOne({ _id: finalSupplierId, customerId: req.customerId }, { $inc: { balance: newRemaining } }, opts);
        }
    } else if (newRemaining !== oldRemaining) {
        await Supplier.updateOne({ _id: invoice.supplierId, customerId: req.customerId }, { $inc: { balance: newRemaining - oldRemaining } }, opts);
    }

    invoice.supplierId = finalSupplierId;
    invoice.date = date ? new Date(date) : invoice.date;
    invoice.items = finalItems.map((it) => ({
        itemId: it.itemId?._id || it.itemId,
        qty: it.qty,
        unitCost: it.unitCost,
        lineTotal: it.lineTotal,
    }));
    invoice.subTotal = finalSubTotal;
    invoice.tax = finalTax;
    invoice.discount = finalDiscount;
    invoice.grandTotal = finalGrandTotal;
    invoice.paymentStatus = computePaymentStatus(finalGrandTotal, paid);
    await invoice.save(opts);

    return { code: 200, body: { status: true, message: 'تم تحديث فاتورة الشراء', data: invoice } };
};

exports.updatePurchaseInvoice = async (req, res) => {
    let session = null;
    try {
        session = await mongoose.startSession();
        session.startTransaction();
        const result = await updatePurchaseInvoiceCore(req, session);
        if (result.code >= 400) {
            await session.abortTransaction();
            return res.status(result.code).json(result.body);
        }
        await session.commitTransaction();
        return res.status(result.code).json(result.body);
    } catch (error) {
        try {
            if (session) await session.abortTransaction();
        } catch (_) {}
        const msg = String(error?.message || '');
        // قاعدة بيانات من غير replica set (زي التطوير المحلي): نكمل من غير transaction
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                const result = await updatePurchaseInvoiceCore(req, null);
                return res.status(result.code).json(result.body);
            } catch (innerError) {
                return res.status(500).json({ status: false, message: innerError.message, data: null });
            }
        }
        return res.status(500).json({ status: false, message: error.message, data: null });
    } finally {
        try {
            if (session) session.endSession();
        } catch (_) {}
    }
};

exports.cancelPurchaseInvoiceNoTx = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'المعرّف غير صالح', data: null });
        }

        const invoice = await PurchaseInvoice.findOne({ _id: id, customerId: req.customerId });
        if (!invoice) {
            return res.status(404).json({ status: false, message: 'فاتورة الشراء غير موجودة', data: null });
        }
        if (invoice.status === 'cancelled') {
            return res.status(400).json({ status: false, message: 'الفاتورة ملغاة بالفعل', data: null });
        }

        for (const line of invoice.items) {
            const hasLaterMovements = await StockMovement.exists({
                customerId: req.customerId,
                itemId: line.itemId,
                date: { $gt: invoice.date },
            });
            if (hasLaterMovements) {
                return res.status(409).json({
                    status: false,
                    message: 'لا يمكن إلغاء الفاتورة لوجود حركات مخزون لاحقة على بعض الأصناف',
                    data: null
                });
            }
        }

        for (const line of invoice.items) {
            const item = await Item.findOne({ _id: line.itemId, customerId: req.customerId });
            if (!item) {
                return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });
            }

            const oldStock = Number(item.quantity);
            const oldAvgCost = Number(item.costPrice);
            const qty = Number(line.qty);
            const unitCost = Number(line.unitCost);
            const { newStock, newAvgCost } = reverseWeightedAverage({ oldStock, oldAvgCost, qty, unitCost });

            if (newStock < 0) {
                return res.status(409).json({ status: false, message: 'لا يمكن إلغاء الفاتورة لأن المخزون سيصبح سالباً', data: null });
            }

            item.quantity = newStock;
            item.costPrice = newAvgCost;
            await item.save();

            await StockMovement.create({
                customerId: req.customerId,
                itemId: item._id,
                qty,
                direction: 'OUT',
                reason: 'PURCHASE_CANCEL',
                referenceType: 'PURCHASE_INVOICE',
                referenceId: invoice._id,
                unitCost,
                date: new Date(),
            });
        }

        const remainingDebt = Number(invoice.grandTotal) - Number(invoice.paidAmount);
        if (remainingDebt !== 0) {
            await Supplier.updateOne(
                { _id: invoice.supplierId, customerId: req.customerId },
                { $inc: { balance: -remainingDebt } }
            );
        }

        invoice.status = 'cancelled';
        invoice.cancelledAt = new Date();
        invoice.cancelledBy = req.user?._id;
        await invoice.save();

        // نلغي حركات الخزينة المرتبطة بدفعات الفاتورة عشان الكاش يرجع
        await voidTreasuryForCancelledPurchase(req.customerId, invoice._id, req.user?._id);

        return res.status(200).json({ status: true, message: 'تم إلغاء فاتورة الشراء', data: invoice });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getPurchaseInvoicesBySupplier = async (req, res) => {
    try {
        const { supplierId } = req.params;
        const { page = 1, limit = 20 } = req.query;
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
        const filter = { customerId: req.customerId, supplierId };

        const [data, total] = await Promise.all([
            PurchaseInvoice.find(filter)
                .populate('supplierId')
                .sort({ date: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            PurchaseInvoice.countDocuments(filter)
        ]);

        res.status(200).json({
            status: true,
            message: 'فواتير الشراء الخاصة بالمورد',
            data,
            pagination: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages: Math.ceil(total / limitNum)
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.exportPurchaseInvoicesToExcel = async (req, res) => {
    try {
        const { from, to } = req.query;
        let filter = { customerId: req.customerId };

        if (from || to) {
            const start = from ? new Date(from) : new Date('1970-01-01');
            const end = to ? new Date(to) : new Date();
            end.setHours(23, 59, 59, 999);
            filter.date = { $gte: start, $lte: end };
        }

        const invoices = await PurchaseInvoice.find(filter)
            .populate('supplierId', 'name')
            .sort({ date: -1 })
            .lean();

        const data = invoices.map(inv => ({
            'رقم الفاتورة': inv.invoiceNumber,
            'التاريخ': inv.date ? inv.date.toISOString().slice(0, 10) : '',
            'المورد': inv.supplierId?.name || 'N/A',
            'عدد الأصناف': inv.items?.length || 0,
            'الإجمالي': inv.grandTotal,
            'المدفوع': inv.paidAmount,
            'حالة الدفع': inv.paymentStatus === 'paid' ? 'مدفوعة' : inv.paymentStatus === 'partial' ? 'مدفوعة جزئيًا' : 'غير مدفوعة',
            'الحالة': inv.status === 'posted' ? 'مرحّلة' : 'ملغية'
        }));

        const buffer = exportExcel(data, 'فواتير المشتريات');

        await InvoiceFile.create({
            customerId: req.customerId,
            buffer: buffer,
            createdAt: new Date()
        });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=purchase-invoices-report.xlsx');
        res.send(buffer);
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// إعادة المحاولة تلقائيًا عند تعارض الكتابة على مسار المعاملة
exports.createPurchaseInvoice = withTransactionRetry(exports.createPurchaseInvoice);
