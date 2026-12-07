const Return = require('../models/Return');
const SaleInvoice = require('../models/SaleInvoice');
const Item = require('../models/Item');
const StockMovement = require('../models/StockMovement');
const AuditLog = require('../models/AuditLog');
const Client = require('../models/Client');
const { computePaymentStatus } = require('../utils/paymentStatus');
const { round2 } = require('../utils/money');
const mongoose = require('mongoose');
const { withTransactionRetry } = require('../utils/retryTransaction');
const { refundTreasuryForSaleReturn, voidEntriesByReferenceSafe } = require('../utils/treasury');
const { WHOLE_QTY_MESSAGE, isWholeQuantity } = require('../utils/quantityRules');

// Mongoose: تمرير session اختياري (لو مفيش transaction شغالة بنكمل من غيرها)
const withSession = (session) => (session ? { session } : {});
const applySession = (query, session) => (session ? query.session(session) : query);

const isTransactionUnsupported = (error) => {
    const msg = String(error?.message || '');
    return (
        msg.includes('Transaction numbers are only allowed') ||
        msg.includes('replica set') ||
        msg.includes('Transaction') && msg.includes('not supported')
    );
};

/**
 * منطق إضافة المرتجع (مشترك بين النسخة اللي بـ transaction واللي من غيرها)
 */
const addReturnCore = async (req, session) => {
    const { saleInvoiceId, quantity, reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(saleInvoiceId)) {
        return { code: 400, body: { status: false, message: 'فاتورة المبيعات المختارة غير صالحة' } };
    }

    // 1. Find the sale invoice
    const sale = await applySession(
        SaleInvoice.findOne({ _id: saleInvoiceId, customerId: req.customerId }),
        session
    );
    if (!sale) {
        return { code: 404, body: { status: false, message: 'فاتورة المبيعات غير موجودة' } };
    }

    // 2. Validate quantity (cannot return more than sold - cumulative)
    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
        return { code: 400, body: { status: false, message: 'الكمية المرتجعة يجب أن تكون رقماً أكبر من صفر' } };
    }
    if (!isWholeQuantity(qty)) {
        return { code: 400, body: { status: false, message: WHOLE_QTY_MESSAGE } };
    }

    const previousReturns = await applySession(
        Return.aggregate([
            { $match: { customerId: req.customerId, saleInvoiceId: sale._id } },
            { $group: { _id: null, total: { $sum: '$quantity' } } }
        ]),
        session
    );
    const alreadyReturned = previousReturns[0]?.total || 0;
    const remainingReturnable = sale.quantity - alreadyReturned;

    if (qty > remainingReturnable) {
        return {
            code: 400,
            body: {
                status: false,
                message: `لا يمكن إرجاع ${qty} قطعة: الكمية المباعة ${sale.quantity}، تم إرجاع ${alreadyReturned} سابقاً، والمتبقي القابل للإرجاع ${remainingReturnable} فقط`
            }
        };
    }

    // 3. Find the item
    const item = await applySession(
        Item.findOne({ modelNumber: sale.modelNumber, customerId: req.customerId }),
        session
    );
    if (!item) {
        return { code: 404, body: { status: false, message: 'المنتج المرتبط بالفاتورة غير موجود في المخزن' } };
    }

    // 4. Create the Return record
    const refundAmount = round2(qty * Number(sale.price));
    const returnRecord = await Return.create(
        [
            {
                customerId: req.customerId,
                saleInvoiceId: sale._id,
                itemId: item._id,
                modelNumber: sale.modelNumber,
                name: sale.name,
                quantity: qty,
                price: round2(sale.price),
                costPrice: round2(sale.costPrice),
                total: refundAmount,
                reason,
                sellerName: sale.sellerName,
                date: new Date()
            }
        ],
        withSession(session)
    );

    // 5. Update Item quantity
    item.quantity += qty;
    await item.save(withSession(session));

    // 6. Record Stock Movement
    await StockMovement.create(
        [
            {
                customerId: req.customerId,
                itemId: item._id,
                qty,
                direction: 'IN',
                reason: 'RETURN',
                referenceType: 'RETURN',
                referenceId: returnRecord[0]._id,
                unitCost: round2(sale.costPrice),
                date: new Date()
            }
        ],
        withSession(session)
    );

    // 7. Record audit log on the original sale invoice
    await AuditLog.create(
        [
            {
                customerId: req.customerId,
                userId: req.user?._id,
                performedBy: req.user?.username || req.user?.email || 'unknown',
                action: 'return_sale_invoice',
                referenceType: 'SALE_INVOICE',
                referenceId: sale._id,
                details: {
                    returnId: returnRecord[0]._id,
                    quantity: qty,
                    refundAmount,
                    reason: reason || null,
                    item: {
                        itemId: item._id,
                        modelNumber: sale.modelNumber,
                        name: sale.name
                    }
                }
            }
        ],
        withSession(session)
    );

    // 8. تحديث سطر الفاتورة الأصلية: الكمية المرتجعة وقيمة المرتجع
    //    الإجمالي الأصلي (total) بيفضل زي ما هو، والمرتجع بيتخصم منه في العرض والحسابات
    sale.returnedQuantity = round2(Number(sale.returnedQuantity || 0) + qty);
    sale.returnedAmount = round2(Number(sale.returnedAmount || 0) + refundAmount);
    const netInvoiceTotal = round2(Number(sale.total || 0) - sale.returnedAmount);
    sale.paymentStatus = computePaymentStatus(netInvoiceTotal, sale.paidAmount);
    await sale.save(withSession(session));

    // 9. تحديث رصيد العميل: المرتجع بيقلل اللي عليه بقيمة المرتجع
    //    (لو دفع أكتر من الباقي، الرصيد بيبقى سالب = رصيد لصالح العميل)
    if (sale.clientId) {
        await Client.updateOne(
            { _id: sale.clientId, customerId: req.customerId },
            { $inc: { balance: -refundAmount } },
            withSession(session)
        );
    }

    // 10. رد الكاش من الخزينة (نفس صندوق التحصيل، وبس القدر اللي اتحصل فعلاً)
    //     الفاتورة الآجلة: مفيش كاش، المرتجع بينزل من المتبقي على العميل
    const treasuryRefunds = await refundTreasuryForSaleReturn({
        customerId: req.customerId,
        sale,
        returnId: returnRecord[0]._id,
        refundAmount,
        userId: req.user?._id || null,
    });

    return {
        code: 201,
        body: {
            status: true,
            message: 'تم تسجيل المرتجع بنجاح',
            data: returnRecord[0],
            invoiceTotals: {
                total: round2(sale.total),
                returnedAmount: sale.returnedAmount,
                paidAmount: round2(sale.paidAmount || 0),
                netTotal: netInvoiceTotal,
                remainingAmount: round2(netInvoiceTotal - Number(sale.paidAmount || 0)),
                paymentStatus: sale.paymentStatus
            },
            treasuryRefunds: treasuryRefunds.map((e) => ({
                accountId: e.accountId,
                amount: e.amount,
                direction: e.direction,
                description: e.description
            }))
        }
    };
};

/**
 * منطق حذف المرتجع (مشترك)
 */
const deleteReturnCore = async (req, session) => {
    const { id } = req.params;
    const returnRecord = await applySession(
        Return.findOne({ _id: id, customerId: req.customerId }),
        session
    );

    if (!returnRecord) {
        return { code: 404, body: { status: false, message: 'سجل المرتجع غير موجود' } };
    }

    // Reverse stock update
    const item = await applySession(Item.findById(returnRecord.itemId), session);
    if (item) {
        item.quantity -= returnRecord.quantity;
        await item.save(withSession(session));
    }

    // إرجاع أثر المرتجع على سطر الفاتورة
    const sale = await applySession(
        SaleInvoice.findOne({ _id: returnRecord.saleInvoiceId, customerId: req.customerId }),
        session
    );
    if (sale) {
        sale.returnedQuantity = Math.max(0, round2(Number(sale.returnedQuantity || 0) - Number(returnRecord.quantity)));
        sale.returnedAmount = Math.max(0, round2(Number(sale.returnedAmount || 0) - Number(returnRecord.total)));
        const netInvoiceTotal = round2(Number(sale.total || 0) - sale.returnedAmount);
        sale.paymentStatus = computePaymentStatus(netInvoiceTotal, sale.paidAmount);
        await sale.save(withSession(session));

        // الرصيد يرجع زي ما كان قبل المرتجع
        if (sale.clientId) {
            await Client.updateOne(
                { _id: sale.clientId, customerId: req.customerId },
                { $inc: { balance: round2(returnRecord.total) } },
                withSession(session)
            );
        }
    }

    // Remove stock movement
    await applySession(
        StockMovement.deleteOne({ referenceId: returnRecord._id, referenceType: 'RETURN' }),
        session
    );

    await applySession(Return.deleteOne({ _id: id }), session);

    // إلغاء حركة الخزينة المرتبطة بالمرتجع (لو كانت اتعملت)
    await voidEntriesByReferenceSafe({
        customerId: req.customerId,
        referenceType: 'sale_return',
        referenceId: String(returnRecord._id),
        voidedBy: req.user?._id || null,
        reason: 'حذف سجل المرتجع',
    });

    return { code: 200, body: { status: true, message: 'تم حذف سجل المرتجع وتحديث المخزن' } };
};

/**
 * @desc    Create a new return from a sale invoice
 * @route   POST /api/returns
 * @access  Private (Admin/Editor)
 */
exports.addReturn = async (req, res) => {
    let session = null;
    try {
        session = await mongoose.startSession();
        session.startTransaction();
        const result = await addReturnCore(req, session);
        if (result.code >= 400) {
            await session.abortTransaction();
            session.endSession();
            return res.status(result.code).json(result.body);
        }
        await session.commitTransaction();
        session.endSession();
        return res.status(result.code).json(result.body);
    } catch (error) {
        try {
            if (session) {
                await session.abortTransaction();
                session.endSession();
            }
        } catch (_) {}

        // قواعد بيانات مفيهاش replica set (زي التطوير المحلي) — بنكمل من غير transaction
        if (isTransactionUnsupported(error)) {
            try {
                const result = await addReturnCore(req, null);
                return res.status(result.code).json(result.body);
            } catch (innerError) {
                return res.status(500).json({ status: false, message: innerError.message });
            }
        }
        return res.status(500).json({ status: false, message: error.message });
    }
};

/**
 * @desc    Get all returns
 * @route   GET /api/returns
 * @access  Private
 */
exports.getReturns = async (req, res) => {
    try {
        const { page = 1, limit = 10, from, to } = req.query;
        let filter = { customerId: req.customerId };

        if (from || to) {
            const start = from ? new Date(from) : new Date('1970-01-01');
            const end = to ? new Date(to) : new Date();
            end.setHours(23, 59, 59, 999);
            filter.date = { $gte: start, $lte: end };
        }

        const skip = (parseInt(page) - 1) * parseInt(limit);
        const total = await Return.countDocuments(filter);

        const returns = await Return.find(filter)
            .sort({ date: -1 })
            .skip(skip)
            .limit(parseInt(limit))
            .lean();

        // Calculate total returns value
        const stats = await Return.aggregate([
            { $match: filter },
            { $group: { _id: null, totalValue: { $sum: "$total" } } }
        ]);
        const totalReturnsValue = round2(stats[0]?.totalValue || 0);

        res.status(200).json({
            status: true,
            message: 'قائمة المرتجعات',
            data: returns,
            totalReturnsValue,
            pagination: {
                total,
                page: parseInt(page),
                limit: parseInt(limit),
                totalPages: Math.ceil(total / parseInt(limit))
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

/**
 * @desc    Delete a return record (Reverts stock update)
 * @route   DELETE /api/returns/:id
 * @access  Private (Admin)
 */
exports.deleteReturn = async (req, res) => {
    let session = null;
    try {
        session = await mongoose.startSession();
        session.startTransaction();
        const result = await deleteReturnCore(req, session);
        if (result.code >= 400) {
            await session.abortTransaction();
            session.endSession();
            return res.status(result.code).json(result.body);
        }
        await session.commitTransaction();
        session.endSession();
        return res.status(result.code).json(result.body);
    } catch (error) {
        try {
            if (session) {
                await session.abortTransaction();
                session.endSession();
            }
        } catch (_) {}

        if (isTransactionUnsupported(error)) {
            try {
                const result = await deleteReturnCore(req, null);
                return res.status(result.code).json(result.body);
            } catch (innerError) {
                return res.status(500).json({ status: false, message: innerError.message });
            }
        }
        return res.status(500).json({ status: false, message: error.message });
    }
};

// إعادة المحاولة تلقائيًا عند تعارض الكتابة على مسار المعاملة
exports.addReturn = withTransactionRetry(exports.addReturn);
