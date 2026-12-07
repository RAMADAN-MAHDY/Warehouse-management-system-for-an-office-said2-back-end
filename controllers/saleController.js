const SaleInvoice = require('../models/SaleInvoice');
const Item = require('../models/Item');
const exportExcel = require('../utils/exportExcel');
const InvoiceFile = require('../models/InvoiceFile');
const StockMovement = require('../models/StockMovement');
const Representative = require('../models/Representative');
const Client = require('../models/Client');
const AuditLog = require('../models/AuditLog');
const Return = require('../models/Return');
const { computePaymentStatus } = require('../utils/paymentStatus');
const { recordTreasuryEntrySafe, voidEntriesByReferenceSafe } = require('../utils/treasury');

// رسالة الصندوق الإلزامي عند وجود دفعة أولى وقت إنشاء الفاتورة
const BOX_REQUIRED_SALE_MSG = 'لازم تختار صندوق الخزينة اللي اتحصل فيه المبلغ المدفوع';

// تسجيل حركة خزينة للدفعة الأولى وقت إنشاء فواتير البيع (كل سطر فاتورة بحركته)
const recordInitialSalePaymentsSafe = async (req, invoices) => {
    const accountId = req.body.accountId;
    if (!accountId) return;
    for (const inv of invoices || []) {
        const amount = round2(Number(inv.paidAmount || 0));
        if (amount <= 0) continue;
        await recordTreasuryEntrySafe({
            customerId: req.customerId,
            accountId,
            direction: 'in',
            amount,
            method: 'cash',
            date: inv.createdAt || new Date(),
            description: `تحصيل دفعة عند إنشاء فاتورة بيع${inv.invoiceNumber ? ' #' + inv.invoiceNumber : ''}`,
            referenceType: 'sale_invoice',
            referenceId: inv._id,
            referenceLabel: inv.invoiceNumber ? `فاتورة بيع #${inv.invoiceNumber}` : `فاتورة بيع ${inv.modelNumber}`,
            clientId: inv.clientId || null,
            createdBy: req.user?._id || null,
        });
    }
};
const TreasuryEntry = require('../models/TreasuryEntry');

// إلغاء حركات الخزينة المرتبطة بفاتورة اتحذفت (تحصيلات + مرتجعاتها)
// بنلغي بدل ما نمنع الحذف: التاجر ممكن يحذف فاتورة غلط، ومنع الحذف بيسيبه محبوس،
// والإلغاء بيسيب أثر في الكشف بدل ما يمسحه.
const voidTreasuryForDeletedSale = async (customerId, saleId, userId) => {
    await voidEntriesByReferenceSafe({
        customerId,
        referenceType: 'sale_invoice',
        referenceId: String(saleId),
        voidedBy: userId || null,
        reason: 'حذف فاتورة البيع',
    });
    await TreasuryEntry.updateMany(
        { customerId, referenceType: 'sale_return', relatedReferenceId: String(saleId), status: 'active' },
        {
            $set: {
                status: 'voided',
                voidedAt: new Date(),
                voidedBy: userId || null,
                voidReason: 'حذف فاتورة البيع',
            },
        }
    );
};
const { round2, allocateProportional } = require('../utils/money');
const { nextSaleInvoiceNumber, currentSaleInvoiceNumber, COUNTER_KEY } = require('../utils/invoiceNumbering');
const { withTransactionRetry } = require('../utils/retryTransaction');
const Counter = require('../models/Counter');
const { cleanSearch, containsRegex } = require('../utils/search');
const mongoose = require('mongoose');
const { checkAndNotifyLowStock } = require('./notificationController');

// صافي قيمة السطر بعد خصم المرتجعات
const lineNetTotal = (invoice) =>
    round2(Number(invoice.total || 0) - Number(invoice.returnedAmount || 0));

// المتبقي على السطر = الإجمالي - المدفوع - المرتجع
const lineRemaining = (invoice) =>
    round2(
        Number(invoice.total || 0) -
        Number(invoice.paidAmount || 0) -
        Number(invoice.returnedAmount || 0)
    );

const formatGroupId = () => {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const mi = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const rand = Math.random().toString(16).slice(2, 6).toUpperCase();
    return `SG-${yyyy}${mm}${dd}-${hh}${mi}${ss}-${rand}`;
};

const SALE_HAS_RETURNS_MESSAGE = 'لا يمكن حذف فاتورة عليها مرتجعات. احذف المرتجعات الأول وبعدين احذف الفاتورة.';

// الفاتورة عليها مرتجعات؟ (حذفها كان بيرجّع المخزون مرتين ويسيب المرتجع معلق)
const saleHasReturns = async (sale, customerId, session) => {
    if (Number(sale.returnedAmount || 0) > 0) return true;
    const query = Return.exists({ customerId, saleInvoiceId: sale._id });
    return Boolean(await (session ? query.session(session) : query));
};

exports.exportSalesToExcel = async (req, res) => {
    try {
        const { from, to } = req.query;
        let filter = { customerId: req.customerId };

        if (from || to) {
            const start = from ? new Date(from) : new Date('1970-01-01');
            const end = to ? new Date(to) : new Date();
            end.setHours(23, 59, 59, 999); // End of day
            filter.createdAt = { $gte: start, $lte: end };
        }

        const sales = await SaleInvoice.find(filter).sort({ createdAt: -1 }).populate('clientId').populate('representativeId').lean();

        const data = sales.map(sale => ({
            'رقم الفاتورة': sale._id.toString(),
            'التاريخ': sale.createdAt ? sale.createdAt.toISOString().slice(0, 10) : '',
            'اسم العميل': (sale.clientId && sale.clientId.name) || 'N/A',
            'اسم المندوب': (sale.representativeId && sale.representativeId.name) || sale.sellerName || 'N/A',
            'المنتج': sale.name,
            'الموديل': sale.modelNumber,
            'الكمية': sale.quantity,
            'السعر': sale.price,
            'الإجمالي': sale.total
        }));

        const buffer = exportExcel(data, 'فواتير المبيعات');

        // حفظ نسخة في قاعدة البيانات للرجوع إليها لاحقاً
        await InvoiceFile.create({
            customerId: req.customerId,
            buffer: buffer,
            createdAt: new Date()
        });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=sales-report.xlsx');
        res.send(buffer);
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.addSaleInvoice = async (req, res) => {
    const session = await mongoose.startSession();
    const runWithTransaction = async () => {
        session.startTransaction();
        const { modelNumber, name, quantity, price, sellerName, representativeId, total: frontTotal, paidAmount: reqPaidAmount, clientId } = req.body;

        let repIdToSave;
        let resolvedSellerName = sellerName;
        if (representativeId) {
            if (!mongoose.Types.ObjectId.isValid(representativeId)) {
                await session.abortTransaction();
                return res.status(400).json({ status: false, message: 'المندوب المختار غير صالح', data: null });
            }
            const rep = await Representative.findOne({ _id: representativeId, customerId: req.customerId, isActive: true }).session(session);
            if (!rep) {
                await session.abortTransaction();
                return res.status(400).json({ status: false, message: 'المندوب غير موجود أو غير نشط', data: null });
            }
            repIdToSave = rep._id;
            resolvedSellerName = rep.name;
        }

        let clientIdToSave;
        let resolvedClientName = req.body.clientName;
        if (clientId) {
            if (!mongoose.Types.ObjectId.isValid(clientId)) {
                await session.abortTransaction();
                return res.status(400).json({ status: false, message: 'العميل المختار غير صالح', data: null });
            }
            const clientExists = await mongoose.model('Client').findOne({ _id: clientId, customerId: req.customerId }).session(session);
            if (!clientExists) {
                await session.abortTransaction();
                return res.status(400).json({ status: false, message: 'العميل المختار غير موجود', data: null });
            }
            clientIdToSave = clientExists._id;
            resolvedClientName = clientExists.name;
        }

        const item = await Item.findOne({ modelNumber, customerId: req.customerId }).session(session);
        if (!item) return res.status(404).json({ status: false, message: 'المنتج غير موجود', data: null });
        if (item.archived) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: `الصنف (${item.name} - ${item.modelNumber}) مؤرشف، مش ممكن تستخدمه في عملية جديدة.`, data: null });
        }

        // خصم ذري: الشرط على الكمية المتاحة جوه الفلتر، والتحديث $inc بالسالب
        // لو رجع null يبقى الكمية مش كفاية (مفيش أي كتابة حصلت)
        const updatedItem = await Item.findOneAndUpdate(
            { _id: item._id, customerId: req.customerId, quantity: { $gte: Number(quantity) } },
            { $inc: { quantity: -Number(quantity) } },
            { new: true, session }
        );
        if (!updatedItem) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: 'الكمية غير متوفرة', data: null });
        }

        const total = round2(Number(quantity) * Number(price));
        const unitCost = item.costPrice || item.price || 0;
        const paidAmount = round2(reqPaidAmount || 0);
        if (paidAmount > total + 0.005) {
            await session.abortTransaction();
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${paidAmount.toFixed(2)}) أكبر من إجمالي الفاتورة (${total.toFixed(2)})`,
                data: null
            });
        }
        if (paidAmount > 0 && !req.body.accountId) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: BOX_REQUIRED_SALE_MSG, data: null });
        }
        const paymentStatus = computePaymentStatus(total, paidAmount);

        const invoice = await SaleInvoice.create(
            [
                {
                    customerId: req.customerId,
                    invoiceNumber: await nextSaleInvoiceNumber(req.customerId, session),
                    modelNumber,
                    name,
                    quantity,
                    price,
                    total,
                    totalCost: quantity * unitCost,
                    paidAmount,
                    paymentStatus,
                    sellerName: resolvedSellerName,
                    clientName: resolvedClientName,
                    clientId: clientIdToSave,
                    representativeId: repIdToSave,
                    costPrice: unitCost
                }
            ],
            { session }
        );

        const created = invoice[0];

        await StockMovement.create(
            [
                {
                    customerId: req.customerId,
                    itemId: item._id,
                    qty: Number(quantity),
                    direction: 'OUT',
                    reason: 'SALE',
                    referenceType: 'SALE_INVOICE',
                    referenceId: created._id,
                    unitCost: unitCost,
                    date: created.createdAt || new Date(),
                }
            ],
            { session }
        );

        // تحديث رصيد العميل بالمبلغ المتبقي (الدين الجديد)
        const remainingDebt = round2(total - paidAmount);
        if (clientIdToSave && remainingDebt > 0) {
            await mongoose.model('Client').updateOne(
                { _id: clientIdToSave, customerId: req.customerId },
                { $inc: { balance: remainingDebt } },
                { session }
            );
        }

        await session.commitTransaction();
        // حركة خزينة للدفعة الأولى (في نفس الصندوق اللي اتحصل فيه المبلغ)
        await recordInitialSalePaymentsSafe(req, [created]);
        checkAndNotifyLowStock(updatedItem, req.customerId);
        return res.status(201).json({ status: true, message: 'تم إضافة فاتورة البيع', data: created });
    };

    try {
        return await runWithTransaction();
    } catch (error) {
        const msg = String(error?.message || '');
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                session.endSession();
            } catch (_) {}
            return await exports.addSaleInvoiceNoTx(req, res);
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

exports.addSaleInvoiceNoTx = async (req, res) => {
    try {
        const { modelNumber, name, quantity, price, sellerName, representativeId, total: frontTotal, paidAmount: reqPaidAmount, clientId } = req.body;

        let repIdToSave;
        let resolvedSellerName = sellerName;
        if (representativeId) {
            if (!mongoose.Types.ObjectId.isValid(representativeId)) {
                return res.status(400).json({ status: false, message: 'المندوب المختار غير صالح', data: null });
            }
            const rep = await Representative.findOne({ _id: representativeId, customerId: req.customerId, isActive: true });
            if (!rep) {
                return res.status(400).json({ status: false, message: 'المندوب غير موجود أو غير نشط', data: null });
            }
            repIdToSave = rep._id;
            resolvedSellerName = rep.name;
        }

        let clientIdToSave;
        if (clientId) {
            if (!mongoose.Types.ObjectId.isValid(clientId)) {
                return res.status(400).json({ status: false, message: 'العميل المختار غير صالح', data: null });
            }
            const clientExists = await mongoose.model('Client').findOne({ _id: clientId, customerId: req.customerId });
            if (!clientExists) {
                return res.status(400).json({ status: false, message: 'العميل المختار غير موجود', data: null });
            }
            clientIdToSave = clientExists._id;
            resolvedClientName = clientExists.name;
        }

        const item = await Item.findOne({ modelNumber, customerId: req.customerId });
        if (!item) return res.status(404).json({ status: false, message: 'المنتج غير موجود', data: null });
        if (item.archived) {
            return res.status(400).json({ status: false, message: `الصنف (${item.name} - ${item.modelNumber}) مؤرشف، مش ممكن تستخدمه في عملية جديدة.`, data: null });
        }

        // خصم ذري (مسار من غير ترانساكشن): نفس الشرط والـ$inc، مفيش أي كتابة لو الكمية مش كفاية
        const updatedItemNoTx = await Item.findOneAndUpdate(
            { _id: item._id, customerId: req.customerId, quantity: { $gte: Number(quantity) } },
            { $inc: { quantity: -Number(quantity) } },
            { new: true }
        );
        if (!updatedItemNoTx) return res.status(400).json({ status: false, message: 'الكمية غير متوفرة', data: null });

        const total = round2(Number(quantity) * Number(price));
        const unitCost = item.costPrice || item.price || 0;
        const paidAmount = round2(reqPaidAmount || 0);
        if (paidAmount > total + 0.005) {
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${paidAmount.toFixed(2)}) أكبر من إجمالي الفاتورة (${total.toFixed(2)})`,
                data: null
            });
        }
        if (paidAmount > 0 && !req.body.accountId) {
            return res.status(400).json({ status: false, message: BOX_REQUIRED_SALE_MSG, data: null });
        }
        const paymentStatus = computePaymentStatus(total, paidAmount);

        const created = await SaleInvoice.create({
            customerId: req.customerId,
            invoiceNumber: await nextSaleInvoiceNumber(req.customerId),
            modelNumber,
            name,
            quantity,
            price,
            total,
            totalCost: quantity * unitCost,
            paidAmount,
            paymentStatus,
            sellerName: resolvedSellerName,
            clientName: resolvedClientName,
            clientId: clientIdToSave,
            representativeId: repIdToSave,
            costPrice: unitCost
        });

        await StockMovement.create({
            customerId: req.customerId,
            itemId: item._id,
            qty: Number(quantity),
            direction: 'OUT',
            reason: 'SALE',
            referenceType: 'SALE_INVOICE',
            referenceId: created._id,
            unitCost: unitCost,
            date: created.createdAt || new Date(),
        });

        // تحديث رصيد العميل بالمبلغ المتبقي (الدين الجديد)
        const remainingDebtNoTx = round2(total - paidAmount);
        if (clientIdToSave && remainingDebtNoTx > 0) {
            await mongoose.model('Client').updateOne(
                { _id: clientIdToSave, customerId: req.customerId },
                { $inc: { balance: remainingDebtNoTx } }
            );
        }

        await recordInitialSalePaymentsSafe(req, [created]);
        checkAndNotifyLowStock(item, req.customerId);
        return res.status(201).json({ status: true, message: 'تم إضافة فاتورة البيع', data: created });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getSaleInvoiceAuditLogs = async (req, res) => {
    try {
        const { id } = req.params;
        const { action } = req.query;
        const filter = {
            customerId: req.customerId,
            referenceType: 'SALE_INVOICE',
            referenceId: id,
            ...(action ? { action } : {})
        };
        const logs = await AuditLog.find(filter)
            .sort({ at: -1 })
            .lean();

        return res.status(200).json({ status: true, message: 'سجل تدقيق الفاتورة', data: logs });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getSaleInvoices = async (req, res) => {
    try {
        const { day, month, year, from, to, page = 1, limit = 10 } = req.query;
        let filter = { customerId: req.customerId };

        if (day) {
            const start = new Date(day);
            const end = new Date(day);
            end.setDate(end.getDate() + 1);
            filter.createdAt = { $gte: start, $lt: end };
        } else if (month) {
            const [y, m] = month.split('-');
            const start = new Date(y, m - 1, 1);
            const end = new Date(y, m, 1);
            filter.createdAt = { $gte: start, $lt: end };
        } else if (year) {
            const start = new Date(year, 0, 1);
            const end = new Date(Number(year) + 1, 0, 1);
            filter.createdAt = { $gte: start, $lt: end };
        } else if (from || to) {
            const start = from ? new Date(from) : new Date('1970-01-01');
            const end = to ? new Date(to) : new Date();
            end.setDate(end.getDate() + 1);
            filter.createdAt = { $gte: start, $lt: end };
        }

        // بحث: اسم المنتج/الموديل/العميل/البائع. وبنرجّع كل أسطر الفاتورة المطابقة عشان الفاتورة تفضل كاملة
        const q = cleanSearch(req.query.search);
        if (q) {
            const rx = containsRegex(q);
            const clients = await Client.find({ customerId: req.customerId, name: rx })
                .select('_id')
                .limit(500)
                .lean();
            const textMatch = {
                ...filter,
                $or: [
                    { name: rx },
                    { modelNumber: rx },
                    { clientName: rx },
                    { sellerName: rx },
                    { clientId: { $in: clients.map((c) => c._id) } },
                ],
            };
            const groupIds = (await SaleInvoice.distinct('invoiceGroupId', textMatch)).filter(Boolean);
            filter = groupIds.length
                ? { ...filter, $or: [...textMatch.$or, { invoiceGroupId: { $in: groupIds } }] }
                : textMatch;
        }

        const skip = (parseInt(page) - 1) * parseInt(limit);
        const total = await SaleInvoice.countDocuments(filter);
        const stats = await SaleInvoice.aggregate([
            { $match: filter },
            { $group: { _id: null, totalValue: { $sum: "$total" } } }
        ]);
        const totalSalesValue = round2(stats[0]?.totalValue || 0);

        const invoices = await SaleInvoice.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(parseInt(limit))
            .populate('clientId')
            .lean();

        const sales = invoices.map(invoice => ({
            ...invoice,
            customer: (invoice.clientId && invoice.clientId.name) || invoice.sellerName || 'N/A',
            // قيم محسوبة بالقرش عشان الواجهة ما تعرضش كسور غريبة
            total: round2(invoice.total),
            paidAmount: round2(invoice.paidAmount || 0),
            returnedQuantity: round2(invoice.returnedQuantity || 0),
            returnedAmount: round2(invoice.returnedAmount || 0),
            netTotal: lineNetTotal(invoice),
            remainingAmount: lineRemaining(invoice)
        }));

        res.status(200).json({
            status: true,
            message: 'فواتير البيع',
            data: sales,
            totalSalesValue,
            pagination: {
                total,
                page: parseInt(page),
                limit: parseInt(limit),
                totalPages: Math.ceil(total / parseInt(limit))
            }
        });
    } catch (error) {
        res.status(500).json({
            status: false,
            message: error.message,
            data: null
        });
    }
};

exports.updateSaleInvoice = async (req, res) => {
    const session = await mongoose.startSession();
    const runWithTransaction = async () => {
        session.startTransaction();
        const { id } = req.params;
        const { quantity, price, sellerName, clientName, clientId, representativeId, paidAmount: reqPaidAmount } = req.body;

        const sale = await SaleInvoice.findOne({ _id: id, customerId: req.customerId }).session(session);
        if (!sale) return res.status(404).json({ status: false, message: 'الفاتورة غير موجودة' });

        let repIdToSave = sale.representativeId;
        let resolvedSellerName = sale.sellerName;
        if (representativeId !== undefined) {
            if (representativeId) {
                if (!mongoose.Types.ObjectId.isValid(representativeId)) {
                    await session.abortTransaction();
                    return res.status(400).json({ status: false, message: 'المندوب المختار غير صالح' });
                }
                const rep = await Representative.findOne({ _id: representativeId, customerId: req.customerId, isActive: true }).session(session);
                if (!rep) {
                    await session.abortTransaction();
                    return res.status(400).json({ status: false, message: 'المندوب غير موجود أو غير نشط' });
                }
                repIdToSave = rep._id;
                resolvedSellerName = rep.name;
            } else {
                repIdToSave = undefined;
                resolvedSellerName = sellerName !== undefined ? sellerName : '';
            }
        } else if (!sale.representativeId && sellerName !== undefined) {
            resolvedSellerName = sellerName;
        }

        let clientIdToSave = sale.clientId;
        let resolvedClientName = sale.clientName;
        if (clientId !== undefined) {
            if (clientId) {
                if (!mongoose.Types.ObjectId.isValid(clientId)) {
                    await session.abortTransaction();
                    return res.status(400).json({ status: false, message: 'العميل المختار غير صالح' });
                }
                const client = await mongoose.model('Client').findOne({ _id: clientId, customerId: req.customerId }).session(session);
                if (!client) {
                    await session.abortTransaction();
                    return res.status(400).json({ status: false, message: 'العميل المختار غير موجود' });
                }
                clientIdToSave = client._id;
                resolvedClientName = client.name;
            } else {
                clientIdToSave = undefined;
                resolvedClientName = clientName !== undefined ? clientName : sale.clientName;
            }
        } else if (!sale.clientId && clientName !== undefined) {
            resolvedClientName = clientName;
        }

        const item = await Item.findOne({ modelNumber: sale.modelNumber, customerId: req.customerId }).session(session);
        if (!item) return res.status(404).json({ status: false, message: 'المنتج غير موجود' });

        const oldQty = Number(sale.quantity);
        const newQty = Number(quantity);
        const delta = newQty - oldQty;

        item.quantity += oldQty;
        if (item.quantity < newQty) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: 'الكمية غير كافية' });
        }
        item.quantity -= newQty;
        await item.save({ session });

        const total = round2(newQty * Number(price));
        const returnedAmountTx = round2(sale.returnedAmount || 0);
        const netTotalTx = round2(total - returnedAmountTx);
        const paidAmount = reqPaidAmount !== undefined ? round2(reqPaidAmount) : round2(sale.paidAmount || 0);
        if (paidAmount > netTotalTx + 0.005) {
            await session.abortTransaction();
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${paidAmount.toFixed(2)}) أكبر من صافي الفاتورة بعد المرتجعات (${netTotalTx.toFixed(2)})`
            });
        }
        const paymentStatus = computePaymentStatus(netTotalTx, paidAmount);

        const before = sale.toObject();

        // ── تحديث رصيد العميل ──
        // يجب حسابه هنا (قبل sale.save) لأننا نحتاج القيم القديمة من `before`
        const oldRemainingDebt = round2(Number(before.total) - Number(before.paidAmount) - Number(before.returnedAmount || 0));
        const newRemainingDebt = round2(total - paidAmount - returnedAmountTx);
        const oldClientId = before.clientId;
        const newClientId = clientIdToSave;
        const clientChanged = String(oldClientId || '') !== String(newClientId || '');

        if (!clientChanged) {
            // نفس العميل — نحسب الفرق فقط
            const debtDelta = newRemainingDebt - oldRemainingDebt;
            if (debtDelta !== 0 && newClientId) {
                await mongoose.model('Client').updateOne(
                    { _id: newClientId, customerId: req.customerId },
                    { $inc: { balance: debtDelta } },
                    { session }
                );
            }
        } else {
            // العميل تغيّر — نُعيد الدين للقديم ونُضيفه للجديد
            if (oldClientId && oldRemainingDebt > 0) {
                await mongoose.model('Client').updateOne(
                    { _id: oldClientId, customerId: req.customerId },
                    { $inc: { balance: -oldRemainingDebt } },
                    { session }
                );
            }
            if (newClientId && newRemainingDebt > 0) {
                await mongoose.model('Client').updateOne(
                    { _id: newClientId, customerId: req.customerId },
                    { $inc: { balance: newRemainingDebt } },
                    { session }
                );
            }
        }

        sale.quantity = newQty;
        sale.price = round2(price);
        sale.total = total;
        sale.totalCost = round2(newQty * Number(sale.costPrice || 0));
        sale.paidAmount = paidAmount;
        sale.paymentStatus = paymentStatus;
        sale.sellerName = resolvedSellerName;
        sale.clientName = resolvedClientName;
        sale.clientId = clientIdToSave;
        sale.representativeId = repIdToSave;
        await sale.save({ session });

        await AuditLog.create([
            {
                customerId: req.customerId,
                userId: req.user?._id,
                performedBy: req.user?.username || req.user?.email || 'unknown',
                action: 'update_sale_invoice',
                referenceType: 'SALE_INVOICE',
                referenceId: sale._id,
                details: {
                    reason: req.body.reason || null
                },
                changes: {
                    before,
                    after: sale.toObject()
                }
            }
        ], { session });

        if (delta !== 0) {
            await StockMovement.create(
                [
                    {
                        customerId: req.customerId,
                        itemId: item._id,
                        qty: Math.abs(delta),
                        direction: delta > 0 ? 'OUT' : 'IN',
                        reason: 'ADJUSTMENT',
                        referenceType: 'SALE_INVOICE',
                        referenceId: sale._id,
                        unitCost: Number(sale.costPrice || 0),
                        date: new Date(),
                    }
                ],
                { session }
            );
        }

        await session.commitTransaction();
        return res.json({ status: true, message: 'تم تحديث الفاتورة', data: sale });
    };

    try {
        return await runWithTransaction();
    } catch (error) {
        const msg = String(error?.message || '');
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                session.endSession();
            } catch (_) {}
            return await exports.updateSaleInvoiceNoTx(req, res);
        }
        try {
            await session.abortTransaction();
        } catch (_) {}
        return res.status(500).json({ status: false, message: error.message });
    } finally {
        try {
            session.endSession();
        } catch (_) {}
    }
};

exports.updateSaleInvoiceNoTx = async (req, res) => {
    try {
        const { id } = req.params;
        const { quantity, price, sellerName, clientName, clientId, representativeId, paidAmount: reqPaidAmount } = req.body;

        const sale = await SaleInvoice.findOne({ _id: id, customerId: req.customerId });
        if (!sale) return res.status(404).json({ status: false, message: 'الفاتورة غير موجودة' });

        let repIdToSave = sale.representativeId;
        let resolvedSellerName = sale.sellerName;
        if (representativeId !== undefined) {
            if (representativeId) {
                if (!mongoose.Types.ObjectId.isValid(representativeId)) {
                    return res.status(400).json({ status: false, message: 'المندوب المختار غير صالح' });
                }
                const rep = await Representative.findOne({ _id: representativeId, customerId: req.customerId, isActive: true });
                if (!rep) {
                    return res.status(400).json({ status: false, message: 'المندوب غير موجود أو غير نشط' });
                }
                repIdToSave = rep._id;
                resolvedSellerName = rep.name;
            } else {
                repIdToSave = undefined;
                resolvedSellerName = sellerName !== undefined ? sellerName : '';
            }
        } else if (!sale.representativeId && sellerName !== undefined) {
            resolvedSellerName = sellerName;
        }

        let clientIdToSave = sale.clientId;
        let resolvedClientName = sale.clientName;
        if (clientId !== undefined) {
            if (clientId) {
                if (!mongoose.Types.ObjectId.isValid(clientId)) {
                    return res.status(400).json({ status: false, message: 'العميل المختار غير صالح' });
                }
                const client = await mongoose.model('Client').findOne({ _id: clientId, customerId: req.customerId });
                if (!client) {
                    return res.status(400).json({ status: false, message: 'العميل المختار غير موجود' });
                }
                clientIdToSave = client._id;
                resolvedClientName = client.name;
            } else {
                clientIdToSave = undefined;
                resolvedClientName = clientName !== undefined ? clientName : sale.clientName;
            }
        } else if (!sale.clientId && clientName !== undefined) {
            resolvedClientName = clientName;
        }

        const item = await Item.findOne({ modelNumber: sale.modelNumber, customerId: req.customerId });
        if (!item) return res.status(404).json({ status: false, message: 'المنتج غير موجود' });

        const oldQty = Number(sale.quantity);
        const newQty = Number(quantity);
        const delta = newQty - oldQty;

        item.quantity += oldQty;
        if (item.quantity < newQty) {
            return res.status(400).json({ status: false, message: 'الكمية غير كافية' });
        }
        item.quantity -= newQty;
        await item.save();

        const total = round2(newQty * Number(price));
        const returnedAmountNoTx = round2(sale.returnedAmount || 0);
        const netTotalNoTx = round2(total - returnedAmountNoTx);
        const paidAmount = reqPaidAmount !== undefined ? round2(reqPaidAmount) : round2(sale.paidAmount || 0);
        if (paidAmount > netTotalNoTx + 0.005) {
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${paidAmount.toFixed(2)}) أكبر من صافي الفاتورة بعد المرتجعات (${netTotalNoTx.toFixed(2)})`
            });
        }
        const paymentStatus = computePaymentStatus(netTotalNoTx, paidAmount);

        const before = sale.toObject();

        // ── تحديث رصيد العميل ──
        const oldRemainingDebtNoTx = round2(Number(before.total) - Number(before.paidAmount) - Number(before.returnedAmount || 0));
        const newRemainingDebtNoTx = round2(total - paidAmount - returnedAmountNoTx);
        const oldClientIdNoTx = before.clientId;
        const newClientIdNoTx = clientIdToSave;
        const clientChangedNoTx = String(oldClientIdNoTx || '') !== String(newClientIdNoTx || '');

        if (!clientChangedNoTx) {
            const debtDeltaNoTx = newRemainingDebtNoTx - oldRemainingDebtNoTx;
            if (debtDeltaNoTx !== 0 && newClientIdNoTx) {
                await mongoose.model('Client').updateOne(
                    { _id: newClientIdNoTx, customerId: req.customerId },
                    { $inc: { balance: debtDeltaNoTx } }
                );
            }
        } else {
            if (oldClientIdNoTx && oldRemainingDebtNoTx > 0) {
                await mongoose.model('Client').updateOne(
                    { _id: oldClientIdNoTx, customerId: req.customerId },
                    { $inc: { balance: -oldRemainingDebtNoTx } }
                );
            }
            if (newClientIdNoTx && newRemainingDebtNoTx > 0) {
                await mongoose.model('Client').updateOne(
                    { _id: newClientIdNoTx, customerId: req.customerId },
                    { $inc: { balance: newRemainingDebtNoTx } }
                );
            }
        }

        sale.quantity = newQty;
        sale.price = round2(price);
        sale.total = total;
        sale.totalCost = round2(newQty * Number(sale.costPrice || 0));
        sale.paidAmount = paidAmount;
        sale.paymentStatus = paymentStatus;
        sale.sellerName = resolvedSellerName;
        sale.clientName = resolvedClientName;
        sale.clientId = clientIdToSave;
        sale.representativeId = repIdToSave;
        await sale.save();

        await AuditLog.create({
            customerId: req.customerId,
            userId: req.user?._id,
            performedBy: req.user?.username || req.user?.email || 'unknown',
            action: 'update_sale_invoice',
            referenceType: 'SALE_INVOICE',
            referenceId: sale._id,
            details: {
                reason: req.body.reason || null
            },
            changes: {
                before,
                after: sale.toObject()
            }
        });

        if (delta !== 0) {
            await StockMovement.create({
                customerId: req.customerId,
                itemId: item._id,
                qty: Math.abs(delta),
                direction: delta > 0 ? 'OUT' : 'IN',
                reason: 'ADJUSTMENT',
                referenceType: 'SALE_INVOICE',
                referenceId: sale._id,
                unitCost: Number(sale.costPrice || 0),
                date: new Date(),
            });
        }

        return res.json({ status: true, message: 'تم تحديث الفاتورة', data: sale });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message });
    }
};

exports.deleteSaleInvoice = async (req, res) => {
    const session = await mongoose.startSession();
    const runWithTransaction = async () => {
        session.startTransaction();
        const { id } = req.params;
        const sale = await SaleInvoice.findOne({ _id: id, customerId: req.customerId }).session(session);
        if (!sale) return res.status(404).json({ status: false, message: 'الفاتورة غير موجودة' });

        if (await saleHasReturns(sale, req.customerId, session)) {
            await session.abortTransaction();
            return res.status(409).json({ status: false, message: SALE_HAS_RETURNS_MESSAGE });
        }

        const item = await Item.findOne({ modelNumber: sale.modelNumber, customerId: req.customerId }).session(session);
        if (item) {
            item.quantity += Number(sale.quantity);
            await item.save({ session });
            await StockMovement.create(
                [
                    {
                        customerId: req.customerId,
                        itemId: item._id,
                        qty: Number(sale.quantity),
                        direction: 'IN',
                        reason: 'RETURN',
                        referenceType: 'SALE_INVOICE',
                        referenceId: sale._id,
                        unitCost: Number(sale.costPrice || 0),
                        date: new Date(),
                    }
                ],
                { session }
            );
        }

        // تراجع رصيد العميل عند الحذف (الدين المتبقي يُعاد للحالة السابقة)
        const remainingDebtOnDelete = round2(Number(sale.total) - Number(sale.paidAmount) - Number(sale.returnedAmount || 0));
        if (sale.clientId && remainingDebtOnDelete > 0) {
            await mongoose.model('Client').updateOne(
                { _id: sale.clientId, customerId: req.customerId },
                { $inc: { balance: -remainingDebtOnDelete } },
                { session }
            );
        }

        await SaleInvoice.deleteOne({ _id: id, customerId: req.customerId }).session(session);
        await voidTreasuryForDeletedSale(req.customerId, sale._id, req.user?._id);
        await session.commitTransaction();
        return res.json({ status: true, message: 'تم حذف الفاتورة' });
    };

    try {
        return await runWithTransaction();
    } catch (error) {
        const msg = String(error?.message || '');
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                session.endSession();
            } catch (_) {}
            return await exports.deleteSaleInvoiceNoTx(req, res);
        }
        try {
            await session.abortTransaction();
        } catch (_) {}
        return res.status(500).json({ status: false, message: error.message });
    } finally {
        try {
            session.endSession();
        } catch (_) {}
    }
};

exports.deleteSaleInvoiceNoTx = async (req, res) => {
    try {
        const { id } = req.params;
        const sale = await SaleInvoice.findOne({ _id: id, customerId: req.customerId });
        if (!sale) return res.status(404).json({ status: false, message: 'الفاتورة غير موجودة' });

        if (await saleHasReturns(sale, req.customerId, null)) {
            return res.status(409).json({ status: false, message: SALE_HAS_RETURNS_MESSAGE });
        }

        const item = await Item.findOne({ modelNumber: sale.modelNumber, customerId: req.customerId });
        if (item) {
            item.quantity += Number(sale.quantity);
            await item.save();
            await StockMovement.create({
                customerId: req.customerId,
                itemId: item._id,
                qty: Number(sale.quantity),
                direction: 'IN',
                reason: 'RETURN',
                referenceType: 'SALE_INVOICE',
                referenceId: sale._id,
                unitCost: Number(sale.costPrice || 0),
                date: new Date(),
            });
        }

        // تراجع رصيد العميل عند الحذف
        const remainingDebtOnDeleteNoTx = round2(Number(sale.total) - Number(sale.paidAmount) - Number(sale.returnedAmount || 0));
        if (sale.clientId && remainingDebtOnDeleteNoTx > 0) {
            await mongoose.model('Client').updateOne(
                { _id: sale.clientId, customerId: req.customerId },
                { $inc: { balance: -remainingDebtOnDeleteNoTx } }
            );
        }

        await SaleInvoice.deleteOne({ _id: id, customerId: req.customerId });
        await voidTreasuryForDeletedSale(req.customerId, sale._id, req.user?._id);
        return res.json({ status: true, message: 'تم حذف الفاتورة' });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message });
    }
};

exports.bulkDeleteSaleInvoices = async (req, res) => {
    try {
        const { ids } = req.body;
        const skipped = [];

        for (const id of ids) {
            const sale = await SaleInvoice.findOne({ _id: id, customerId: req.customerId });
            if (sale && (await saleHasReturns(sale, req.customerId, null))) {
                skipped.push({ id, reason: SALE_HAS_RETURNS_MESSAGE });
                continue;
            }
            if (sale) {
                const item = await Item.findOne({ modelNumber: sale.modelNumber, customerId: req.customerId });
                if (item) {
                    item.quantity += sale.quantity;
                    await item.save();
                    await StockMovement.create({
                        customerId: req.customerId,
                        itemId: item._id,
                        qty: Number(sale.quantity),
                        direction: 'IN',
                        reason: 'RETURN',
                        referenceType: 'SALE_INVOICE',
                        referenceId: sale._id,
                        unitCost: Number(sale.costPrice || 0),
                        date: new Date(),
                    });
                }
                // تراجع رصيد العميل عند الحذف الجماعي
                const remainingDebtBulk = Number(sale.total) - Number(sale.paidAmount);
                if (sale.clientId && remainingDebtBulk > 0) {
                    await mongoose.model('Client').updateOne(
                        { _id: sale.clientId, customerId: req.customerId },
                        { $inc: { balance: -remainingDebtBulk } }
                    );
                }

                await SaleInvoice.findByIdAndDelete(id);
                await voidTreasuryForDeletedSale(req.customerId, sale._id, req.user?._id);
            }
        }

        const message = skipped.length
            ? `تم حذف ${ids.length - skipped.length} فاتورة، وتم تخطي ${skipped.length} لأن عليها مرتجعات`
            : 'تم حذف الفواتير المحددة بنجاح!';
        res.json({ status: true, message, skipped });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.getSalesByRepresentative = async (req, res) => {
    try {
        const { representativeId } = req.params;
        const { page = 1, limit = 20 } = req.query;
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
        const filter = { customerId: req.customerId, representativeId };

        const [data, total] = await Promise.all([
            SaleInvoice.find(filter)
                .sort({ createdAt: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            SaleInvoice.countDocuments(filter)
        ]);

        res.status(200).json({
            status: true,
            message: 'مبيعات المندوب',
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

exports.addSaleInvoicePayment = async (req, res) => {
    const session = await mongoose.startSession();
    const runWithTransaction = async () => {
        session.startTransaction();
        const { id } = req.params;
        const { amount, method, referenceNumber, note } = req.body;

        if (!mongoose.Types.ObjectId.isValid(id)) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: 'الفاتورة غير موجودة', data: null });
        }

        const sale = await SaleInvoice.findOne({ _id: id, customerId: req.customerId }).session(session);
        if (!sale) {
            await session.abortTransaction();
            return res.status(404).json({ status: false, message: 'الفاتورة غير موجودة', data: null });
        }

        const remaining = lineRemaining(sale);
        const payAmount = round2(amount);
        if (payAmount <= 0) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: 'المبلغ يجب أن يكون أكبر من صفر', data: null });
        }
        if (payAmount > remaining + 0.005) {
            await session.abortTransaction();
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${payAmount.toFixed(2)}) أكبر من المتبقي (${remaining.toFixed(2)})`,
                data: null
            });
        }

        const before = sale.toObject();
        const newPaidAmount = round2(Number(sale.paidAmount || 0) + payAmount);
        sale.paidAmount = newPaidAmount;
        sale.paymentStatus = computePaymentStatus(lineNetTotal(sale), newPaidAmount);
        await sale.save({ session });

        if (sale.clientId) {
            await Client.updateOne(
                { _id: sale.clientId, customerId: req.customerId },
                { $inc: { balance: round2(-Number(amount)) } },
                { session }
            );
        }

        await AuditLog.create(
            [
                {
                    customerId: req.customerId,
                    userId: req.user?._id,
                    performedBy: req.user?.username || req.user?.email || 'unknown',
                    action: 'sale_invoice_payment',
                    referenceType: 'SALE_INVOICE',
                    referenceId: sale._id,
                    details: {
                        amount: payAmount,
                        method: method || 'cash',
                        referenceNumber: referenceNumber || null,
                        note: note || null
                    },
                    changes: { before, after: sale.toObject() }
                }
            ],
            { session }
        );

        await session.commitTransaction();

        // حركة خزينة اختيارية: لو المستخدم اختار صندوق بنسجل التحصيل فيه (أي خطأ هنا ما بيكسرش الدفعة)
        await recordTreasuryEntrySafe({
            customerId: req.customerId,
            accountId: req.body.accountId,
            direction: 'in',
            amount: payAmount,
            method: method || 'cash',
            date: req.body.date,
            description: `تحصيل دفعة من عميل - فاتورة بيع${sale.invoiceNumber ? ' #' + sale.invoiceNumber : ''}`,
            referenceType: 'sale_invoice',
            referenceId: sale._id,
            referenceLabel: sale.invoiceNumber ? `فاتورة بيع #${sale.invoiceNumber}` : `فاتورة بيع ${sale.modelNumber}`,
            clientId: sale.clientId || null,
            createdBy: req.user?._id || null,
        });

        return res.json({ status: true, message: 'تم تسجيل الدفعة', data: sale });
    };

    try {
        return await runWithTransaction();
    } catch (error) {
        const msg = String(error?.message || '');
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                session.endSession();
            } catch (_) {}
            return await exports.addSaleInvoicePaymentNoTx(req, res);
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

exports.addSaleInvoicePaymentNoTx = async (req, res) => {
    try {
        const { id } = req.params;
        const { amount, method, referenceNumber, note } = req.body;

        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'الفاتورة غير موجودة', data: null });
        }

        const sale = await SaleInvoice.findOne({ _id: id, customerId: req.customerId });
        if (!sale) {
            return res.status(404).json({ status: false, message: 'الفاتورة غير موجودة', data: null });
        }

        const remaining = lineRemaining(sale);
        const payAmount = round2(amount);
        if (payAmount <= 0) {
            return res.status(400).json({ status: false, message: 'المبلغ يجب أن يكون أكبر من صفر', data: null });
        }
        if (payAmount > remaining + 0.005) {
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${payAmount.toFixed(2)}) أكبر من المتبقي (${remaining.toFixed(2)})`,
                data: null
            });
        }

        const before = sale.toObject();
        const newPaidAmount = round2(Number(sale.paidAmount || 0) + payAmount);
        sale.paidAmount = newPaidAmount;
        sale.paymentStatus = computePaymentStatus(lineNetTotal(sale), newPaidAmount);
        await sale.save();

        if (sale.clientId) {
            await Client.updateOne(
                { _id: sale.clientId, customerId: req.customerId },
                { $inc: { balance: round2(-Number(amount)) } }
            );
        }

        await AuditLog.create({
            customerId: req.customerId,
            userId: req.user?._id,
            performedBy: req.user?.username || req.user?.email || 'unknown',
            action: 'sale_invoice_payment',
            referenceType: 'SALE_INVOICE',
            referenceId: sale._id,
            details: {
                amount: Number(amount),
                method: method || 'cash',
                referenceNumber: referenceNumber || null,
                note: note || null
            },
            changes: { before, after: sale.toObject() }
        });

        await recordTreasuryEntrySafe({
            customerId: req.customerId,
            accountId: req.body.accountId,
            direction: 'in',
            amount: payAmount,
            method: method || 'cash',
            date: req.body.date,
            description: `تحصيل دفعة من عميل - فاتورة بيع${sale.invoiceNumber ? ' #' + sale.invoiceNumber : ''}`,
            referenceType: 'sale_invoice',
            referenceId: sale._id,
            referenceLabel: sale.invoiceNumber ? `فاتورة بيع #${sale.invoiceNumber}` : `فاتورة بيع ${sale.modelNumber}`,
            clientId: sale.clientId || null,
            createdBy: req.user?._id || null,
        });

        return res.json({ status: true, message: 'تم تسجيل الدفعة', data: sale });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.addSaleInvoiceGroup = async (req, res) => {
    const session = await mongoose.startSession();
    const runWithTransaction = async () => {
        session.startTransaction();
        const { items, sellerName, representativeId, clientName, clientId, paidAmount: reqPaidAmount } = req.body;

        if (!items || !Array.isArray(items) || items.length === 0) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: 'يجب تقديم قائمة صالحة من المنتجات', data: null });
        }

        let repIdToSave;
        let resolvedSellerName = sellerName;
        if (representativeId) {
            if (!mongoose.Types.ObjectId.isValid(representativeId)) {
                await session.abortTransaction();
                return res.status(400).json({ status: false, message: 'المندوب المختار غير صالح', data: null });
            }
            const rep = await Representative.findOne({ _id: representativeId, customerId: req.customerId, isActive: true }).session(session);
            if (!rep) {
                await session.abortTransaction();
                return res.status(400).json({ status: false, message: 'المندوب غير موجود أو غير نشط', data: null });
            }
            repIdToSave = rep._id;
            resolvedSellerName = rep.name;
        }

        let clientIdToSave;
        let resolvedClientName = clientName;
        if (clientId) {
            if (!mongoose.Types.ObjectId.isValid(clientId)) {
                await session.abortTransaction();
                return res.status(400).json({ status: false, message: 'العميل المختار غير صالح', data: null });
            }
            const clientExists = await mongoose.model('Client').findOne({ _id: clientId, customerId: req.customerId }).session(session);
            if (!clientExists) {
                await session.abortTransaction();
                return res.status(400).json({ status: false, message: 'العميل المختار غير موجود', data: null });
            }
            clientIdToSave = clientExists._id;
            resolvedClientName = clientExists.name;
        }

        const requestedTotals = {};
        for (const line of items) {
            const m = line.modelNumber;
            requestedTotals[m] = (requestedTotals[m] || 0) + Number(line.quantity);
        }

        const itemDocs = {};
        for (const modelNum of Object.keys(requestedTotals)) {
            const item = await Item.findOne({ modelNumber: modelNum, customerId: req.customerId }).session(session);
            if (!item) {
                await session.abortTransaction();
                return res.status(404).json({ status: false, message: `المنتج (${modelNum}) غير موجود`, data: null });
            }
            if (item.archived) {
                return res.status(400).json({ status: false, message: `الصنف (${item.name} - ${item.modelNumber}) مؤرشف، مش ممكن تستخدمه في عملية جديدة.`, data: null });
            }
            if (item.quantity < requestedTotals[modelNum]) {
                await session.abortTransaction();
                return res.status(400).json({
                    status: false,
                    message: `الكمية المتاحة من المنتج (${item.name} - ${modelNum}) غير كافية (المطلوب: ${requestedTotals[modelNum]}، المتاح: ${item.quantity})`,
                    data: null
                });
            }
            itemDocs[modelNum] = item;
        }

        const lineTotals = items.map((line) => round2(Number(line.quantity) * Number(line.price)));
        const totalGroupPrice = round2(lineTotals.reduce((sum, v) => sum + v, 0));
        const initialPayment = round2(reqPaidAmount || 0);

        if (initialPayment > totalGroupPrice + 0.005) {
            await session.abortTransaction();
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${initialPayment.toFixed(2)}) أكبر من إجمالي الفاتورة (${totalGroupPrice.toFixed(2)})`,
                data: null
            });
        }
        if (initialPayment > 0 && !req.body.accountId) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: BOX_REQUIRED_SALE_MSG, data: null });
        }

        // توزيع الدفعة المقدمة على السطور بنسبة قيمة كل سطر (مش كلها على أول سطر)
        const initialAllocations = allocateProportional(initialPayment, lineTotals);

        const groupId = formatGroupId();
        const createdInvoices = [];

        for (let lineIndex = 0; lineIndex < items.length; lineIndex++) {
            const line = items[lineIndex];
            const item = itemDocs[line.modelNumber];
            const lineQty = Number(line.quantity);
            const linePrice = round2(line.price);
            const lineTotal = lineTotals[lineIndex];
            const unitCost = item.costPrice || item.price || 0;

            item.quantity -= lineQty;
            await item.save({ session });

            const linePaidAmount = initialAllocations[lineIndex];

            const paymentStatus = computePaymentStatus(lineTotal, linePaidAmount);

            const invoice = await SaleInvoice.create(
                [
                    {
                        customerId: req.customerId,
                        invoiceNumber: await nextSaleInvoiceNumber(req.customerId, session),
                        modelNumber: line.modelNumber,
                        name: line.name,
                        quantity: lineQty,
                        price: linePrice,
                        total: lineTotal,
                        totalCost: lineQty * unitCost,
                        paidAmount: linePaidAmount,
                        paymentStatus,
                        sellerName: resolvedSellerName,
                        clientName: resolvedClientName,
                        clientId: clientIdToSave,
                        representativeId: repIdToSave,
                        costPrice: unitCost,
                        invoiceGroupId: groupId
                    }
                ],
                { session }
            );

            const created = invoice[0];
            createdInvoices.push(created);

            await StockMovement.create(
                [
                    {
                        customerId: req.customerId,
                        itemId: item._id,
                        qty: lineQty,
                        direction: 'OUT',
                        reason: 'SALE',
                        referenceType: 'SALE_INVOICE',
                        referenceId: created._id,
                        unitCost: unitCost,
                        date: created.createdAt || new Date(),
                    }
                ],
                { session }
            );

            checkAndNotifyLowStock(item, req.customerId);
        }

        // تحديث رصيد العميل بإجمالي الدين للمجموعة (مرة واحدة فقط)
        const groupRemainingDebt = Math.max(0, round2(totalGroupPrice - initialPayment));
        if (clientIdToSave && groupRemainingDebt > 0) {
            await mongoose.model('Client').updateOne(
                { _id: clientIdToSave, customerId: req.customerId },
                { $inc: { balance: groupRemainingDebt } },
                { session }
            );
        }

        await session.commitTransaction();
        // حركة خزينة للدفعة الأولى على المجموعة (حركة لكل سطر فاتورة)
        await recordInitialSalePaymentsSafe(req, createdInvoices);

        const groupTotals = {
            subTotal: totalGroupPrice,
            grandTotal: totalGroupPrice,
            paidAmount: initialPayment,
            remainingDebt: Math.max(0, round2(totalGroupPrice - initialPayment)),
            itemCount: createdInvoices.length,
            paymentStatus: computePaymentStatus(totalGroupPrice, initialPayment)
        };

        return res.status(201).json({
            status: true,
            message: 'تم إضافة مبيعات المجموعة بنجاح',
            invoiceGroupId: groupId,
            totals: groupTotals,
            data: createdInvoices
        });
    };

    try {
        return await runWithTransaction();
    } catch (error) {
        const msg = String(error?.message || '');
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                session.endSession();
            } catch (_) {}
            return await exports.addSaleInvoiceGroupNoTx(req, res);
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

exports.addSaleInvoiceGroupNoTx = async (req, res) => {
    try {
        const { items, sellerName, representativeId, clientName, clientId, paidAmount: reqPaidAmount } = req.body;

        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ status: false, message: 'يجب تقديم قائمة صالحة من المنتجات', data: null });
        }

        let repIdToSave;
        let resolvedSellerName = sellerName;
        if (representativeId) {
            if (!mongoose.Types.ObjectId.isValid(representativeId)) {
                return res.status(400).json({ status: false, message: 'المندوب المختار غير صالح', data: null });
            }
            const rep = await Representative.findOne({ _id: representativeId, customerId: req.customerId, isActive: true });
            if (!rep) {
                return res.status(400).json({ status: false, message: 'المندوب غير موجود أو غير نشط', data: null });
            }
            repIdToSave = rep._id;
            resolvedSellerName = rep.name;
        }

        let clientIdToSave;
        let resolvedClientName = clientName;
        if (clientId) {
            if (!mongoose.Types.ObjectId.isValid(clientId)) {
                return res.status(400).json({ status: false, message: 'العميل المختار غير صالح', data: null });
            }
            const clientExists = await mongoose.model('Client').findOne({ _id: clientId, customerId: req.customerId });
            if (!clientExists) {
                return res.status(400).json({ status: false, message: 'العميل المختار غير موجود', data: null });
            }
            clientIdToSave = clientExists._id;
            resolvedClientName = clientExists.name;
        }

        const requestedTotals = {};
        for (const line of items) {
            const m = line.modelNumber;
            requestedTotals[m] = (requestedTotals[m] || 0) + Number(line.quantity);
        }

        const itemDocs = {};
        for (const modelNum of Object.keys(requestedTotals)) {
            const item = await Item.findOne({ modelNumber: modelNum, customerId: req.customerId });
            if (!item) {
                return res.status(404).json({ status: false, message: `المنتج (${modelNum}) غير موجود`, data: null });
            }
            if (item.archived) {
                return res.status(400).json({ status: false, message: `الصنف (${item.name} - ${item.modelNumber}) مؤرشف، مش ممكن تستخدمه في عملية جديدة.`, data: null });
            }
            if (item.quantity < requestedTotals[modelNum]) {
                return res.status(400).json({
                    status: false,
                    message: `الكمية المتاحة من المنتج (${item.name} - ${modelNum}) غير كافية (المطلوب: ${requestedTotals[modelNum]}، المتاح: ${item.quantity})`,
                    data: null
                });
            }
            itemDocs[modelNum] = item;
        }

        const lineTotals = items.map((line) => round2(Number(line.quantity) * Number(line.price)));
        const totalGroupPrice = round2(lineTotals.reduce((sum, v) => sum + v, 0));
        const initialPayment = round2(reqPaidAmount || 0);

        if (initialPayment > totalGroupPrice + 0.005) {
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${initialPayment.toFixed(2)}) أكبر من إجمالي الفاتورة (${totalGroupPrice.toFixed(2)})`,
                data: null
            });
        }
        if (initialPayment > 0 && !req.body.accountId) {
            return res.status(400).json({ status: false, message: BOX_REQUIRED_SALE_MSG, data: null });
        }

        // توزيع الدفعة المقدمة على السطور بنسبة قيمة كل سطر (مش كلها على أول سطر)
        const initialAllocations = allocateProportional(initialPayment, lineTotals);

        const groupId = formatGroupId();
        const createdInvoices = [];

        for (let lineIndex = 0; lineIndex < items.length; lineIndex++) {
            const line = items[lineIndex];
            const item = itemDocs[line.modelNumber];
            const lineQty = Number(line.quantity);
            const linePrice = round2(line.price);
            const lineTotal = lineTotals[lineIndex];
            const unitCost = item.costPrice || item.price || 0;

            item.quantity -= lineQty;
            await item.save();

            const linePaidAmount = initialAllocations[lineIndex];

            const paymentStatus = computePaymentStatus(lineTotal, linePaidAmount);

            const created = await SaleInvoice.create({
                customerId: req.customerId,
                invoiceNumber: await nextSaleInvoiceNumber(req.customerId),
                modelNumber: line.modelNumber,
                name: line.name,
                quantity: lineQty,
                price: linePrice,
                total: lineTotal,
                totalCost: lineQty * unitCost,
                paidAmount: linePaidAmount,
                paymentStatus,
                sellerName: resolvedSellerName,
                clientName: resolvedClientName,
                clientId: clientIdToSave,
                representativeId: repIdToSave,
                costPrice: unitCost,
                invoiceGroupId: groupId
            });

            createdInvoices.push(created);

            await StockMovement.create({
                customerId: req.customerId,
                itemId: item._id,
                qty: lineQty,
                direction: 'OUT',
                reason: 'SALE',
                referenceType: 'SALE_INVOICE',
                referenceId: created._id,
                unitCost: unitCost,
                date: created.createdAt || new Date(),
            });

            checkAndNotifyLowStock(item, req.customerId);
        }

        // تحديث رصيد العميل بإجمالي الدين للمجموعة (مرة واحدة فقط)
        const groupRemainingDebtNoTx = Math.max(0, round2(totalGroupPrice - initialPayment));
        if (clientIdToSave && groupRemainingDebtNoTx > 0) {
            await mongoose.model('Client').updateOne(
                { _id: clientIdToSave, customerId: req.customerId },
                { $inc: { balance: groupRemainingDebtNoTx } }
            );
        }

        await recordInitialSalePaymentsSafe(req, createdInvoices);

        const groupTotals = {
            subTotal: totalGroupPrice,
            grandTotal: totalGroupPrice,
            paidAmount: initialPayment,
            remainingDebt: Math.max(0, round2(totalGroupPrice - initialPayment)),
            itemCount: createdInvoices.length,
            paymentStatus: computePaymentStatus(totalGroupPrice, initialPayment)
        };

        return res.status(201).json({
            status: true,
            message: 'تم إضافة مبيعات المجموعة بنجاح',
            invoiceGroupId: groupId,
            totals: groupTotals,
            data: createdInvoices
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.addGroupPayment = async (req, res) => {
    const session = await mongoose.startSession();
    const runWithTransaction = async () => {
        session.startTransaction();
        const { groupId } = req.params;
        const { amount, method, referenceNumber, note } = req.body;

        const sales = await SaleInvoice.find({ invoiceGroupId: groupId, customerId: req.customerId })
            .sort({ createdAt: 1 })
            .session(session);

        if (!sales || sales.length === 0) {
            await session.abortTransaction();
            return res.status(404).json({ status: false, message: 'مجموعة الفواتير غير موجودة', data: null });
        }

        const totalRemaining = round2(sales.reduce((sum, s) => sum + lineRemaining(s), 0));
        const groupPayAmount = round2(amount);

        if (groupPayAmount <= 0) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: 'المبلغ يجب أن يكون أكبر من صفر', data: null });
        }
        if (groupPayAmount > totalRemaining + 0.005) {
            await session.abortTransaction();
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${groupPayAmount.toFixed(2)}) أكبر من المتبقي على المجموعة (${totalRemaining.toFixed(2)})`,
                data: null
            });
        }

        // توزيع الدفعة على السطور بنسبة المتبقي على كل سطر، بحيث كل سطر يعكس نصيبه
        const groupAllocations = allocateProportional(groupPayAmount, sales.map((s) => lineRemaining(s)));
        const updatedSales = [];

        for (let lineIndex = 0; lineIndex < sales.length; lineIndex++) {
            const s = sales[lineIndex];
            const currentPay = groupAllocations[lineIndex];
            if (currentPay <= 0) continue;

            const before = s.toObject();
            const newPaidAmount = round2(Number(s.paidAmount || 0) + currentPay);
            s.paidAmount = newPaidAmount;
            s.paymentStatus = computePaymentStatus(lineNetTotal(s), newPaidAmount);
            await s.save({ session });
            updatedSales.push(s);

            await AuditLog.create(
                [
                    {
                        customerId: req.customerId,
                        userId: req.user?._id,
                        performedBy: req.user?.username || req.user?.email || 'unknown',
                        action: 'sale_invoice_payment',
                        referenceType: 'SALE_INVOICE',
                        referenceId: s._id,
                        details: {
                            amount: currentPay,
                            groupTotalPayment: groupPayAmount,
                            invoiceGroupId: groupId,
                            method: method || 'cash',
                            referenceNumber: referenceNumber || null,
                            note: note || null
                        },
                        changes: { before, after: s.toObject() }
                    }
                ],
                { session }
            );
        }

        const targetClientId = sales.find(s => s.clientId)?.clientId;
        if (targetClientId) {
            await Client.updateOne(
                { _id: targetClientId, customerId: req.customerId },
                { $inc: { balance: round2(-Number(amount)) } },
                { session }
            );
        }

        await session.commitTransaction();

        // حركة خزينة اختيارية لدفعة المجموعة
        await recordTreasuryEntrySafe({
            customerId: req.customerId,
            accountId: req.body.accountId,
            direction: 'in',
            amount: groupPayAmount,
            method: method || 'cash',
            date: req.body.date,
            description: 'تحصيل دفعة على مجموعة فواتير بيع',
            referenceType: 'sale_invoice_group',
            referenceId: groupId,
            referenceLabel: 'مجموعة فواتير بيع',
            clientId: targetClientId || null,
            createdBy: req.user?._id || null,
        });

        const allSales = await SaleInvoice.find({ invoiceGroupId: groupId, customerId: req.customerId }).lean();
        const totalGrand = round2(allSales.reduce((sum, s) => sum + lineNetTotal(s), 0));
        const totalPaid = round2(allSales.reduce((sum, s) => sum + Number(s.paidAmount || 0), 0));

        const groupTotals = {
            grandTotal: totalGrand,
            paidAmount: totalPaid,
            remainingDebt: Math.max(0, round2(totalGrand - totalPaid)),
            itemCount: allSales.length,
            paymentStatus: computePaymentStatus(totalGrand, totalPaid)
        };

        return res.json({
            status: true,
            message: 'تم تسجيل الدفعة على المجموعة بنجاح',
            invoiceGroupId: groupId,
            totals: groupTotals,
            data: allSales
        });
    };

    try {
        return await runWithTransaction();
    } catch (error) {
        const msg = String(error?.message || '');
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                session.endSession();
            } catch (_) {}
            return await exports.addGroupPaymentNoTx(req, res);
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

exports.addGroupPaymentNoTx = async (req, res) => {
    try {
        const { groupId } = req.params;
        const { amount, method, referenceNumber, note } = req.body;

        const sales = await SaleInvoice.find({ invoiceGroupId: groupId, customerId: req.customerId })
            .sort({ createdAt: 1 });

        if (!sales || sales.length === 0) {
            return res.status(404).json({ status: false, message: 'مجموعة الفواتير غير موجودة', data: null });
        }

        const totalRemaining = round2(sales.reduce((sum, s) => sum + lineRemaining(s), 0));
        const groupPayAmount = round2(amount);

        if (groupPayAmount <= 0) {
            return res.status(400).json({ status: false, message: 'المبلغ يجب أن يكون أكبر من صفر', data: null });
        }
        if (groupPayAmount > totalRemaining + 0.005) {
            return res.status(400).json({
                status: false,
                message: `المبلغ المدفوع (${groupPayAmount.toFixed(2)}) أكبر من المتبقي على المجموعة (${totalRemaining.toFixed(2)})`,
                data: null
            });
        }

        // توزيع الدفعة على السطور بنسبة المتبقي على كل سطر، بحيث كل سطر يعكس نصيبه
        const groupAllocations = allocateProportional(groupPayAmount, sales.map((s) => lineRemaining(s)));

        for (let lineIndex = 0; lineIndex < sales.length; lineIndex++) {
            const s = sales[lineIndex];
            const currentPay = groupAllocations[lineIndex];
            if (currentPay <= 0) continue;

            const before = s.toObject();
            const newPaidAmount = round2(Number(s.paidAmount || 0) + currentPay);
            s.paidAmount = newPaidAmount;
            s.paymentStatus = computePaymentStatus(lineNetTotal(s), newPaidAmount);
            await s.save();

            await AuditLog.create({
                customerId: req.customerId,
                userId: req.user?._id,
                performedBy: req.user?.username || req.user?.email || 'unknown',
                action: 'sale_invoice_payment',
                referenceType: 'SALE_INVOICE',
                referenceId: s._id,
                details: {
                    amount: currentPay,
                    groupTotalPayment: groupPayAmount,
                    invoiceGroupId: groupId,
                    method: method || 'cash',
                    referenceNumber: referenceNumber || null,
                    note: note || null
                },
                changes: { before, after: s.toObject() }
            });
        }

        const targetClientId = sales.find(s => s.clientId)?.clientId;
        if (targetClientId) {
            await Client.updateOne(
                { _id: targetClientId, customerId: req.customerId },
                { $inc: { balance: round2(-Number(amount)) } }
            );
        }

        await recordTreasuryEntrySafe({
            customerId: req.customerId,
            accountId: req.body.accountId,
            direction: 'in',
            amount: groupPayAmount,
            method: method || 'cash',
            date: req.body.date,
            description: 'تحصيل دفعة على مجموعة فواتير بيع',
            referenceType: 'sale_invoice_group',
            referenceId: groupId,
            referenceLabel: 'مجموعة فواتير بيع',
            clientId: targetClientId || null,
            createdBy: req.user?._id || null,
        });

        const allSales = await SaleInvoice.find({ invoiceGroupId: groupId, customerId: req.customerId }).lean();
        const totalGrand = round2(allSales.reduce((sum, s) => sum + lineNetTotal(s), 0));
        const totalPaid = round2(allSales.reduce((sum, s) => sum + Number(s.paidAmount || 0), 0));

        const groupTotals = {
            grandTotal: totalGrand,
            paidAmount: totalPaid,
            remainingDebt: Math.max(0, round2(totalGrand - totalPaid)),
            itemCount: allSales.length,
            paymentStatus: computePaymentStatus(totalGrand, totalPaid)
        };

        return res.json({
            status: true,
            message: 'تم تسجيل الدفعة على المجموعة بنجاح',
            invoiceGroupId: groupId,
            totals: groupTotals,
            data: allSales
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getSaleInvoiceGroup = async (req, res) => {
    try {
        const { groupId } = req.params;
        const sales = await SaleInvoice.find({ customerId: req.customerId, invoiceGroupId: groupId })
            .sort({ createdAt: 1 })
            .populate('clientId')
            .populate('representativeId')
            .lean();

        if (!sales || sales.length === 0) {
            return res.status(404).json({ status: false, message: 'مجموعة الفواتير غير موجودة', data: null });
        }

        const totalGrand = round2(sales.reduce((sum, s) => sum + lineNetTotal(s), 0));
        const totalPaid = round2(sales.reduce((sum, s) => sum + Number(s.paidAmount || 0), 0));

        const groupTotals = {
            subTotal: totalGrand,
            grandTotal: totalGrand,
            paidAmount: totalPaid,
            remainingDebt: Math.max(0, round2(totalGrand - totalPaid)),
            itemCount: sales.length,
            paymentStatus: computePaymentStatus(totalGrand, totalPaid)
        };

        return res.status(200).json({
            status: true,
            message: 'فواتير المجموعة',
            invoiceGroupId: groupId,
            totals: groupTotals,
            data: sales
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};


// ===== ترقيم فواتير البيع القديمة =====
// بيرقّم فواتير الشركة اللي لسه من غير رقم بالترتيب الزمني، وبيظبط العدّاد على آخر رقم (idempotent)
exports.backfillSaleInvoiceNumbers = async (req, res) => {
    try {
        const missing = await SaleInvoice.find({
            customerId: req.customerId,
            $or: [{ invoiceNumber: null }, { invoiceNumber: { $exists: false } }],
        })
            .sort({ createdAt: 1, _id: 1 })
            .select('_id')
            .lean();

        let seq = await currentSaleInvoiceNumber(req.customerId);
        const startSeq = seq;
        for (const doc of missing) {
            seq += 1;
            await SaleInvoice.updateOne(
                { _id: doc._id, customerId: req.customerId },
                { $set: { invoiceNumber: seq } }
            );
        }
        if (seq > startSeq) {
            await Counter.updateOne(
                { customerId: req.customerId, key: COUNTER_KEY },
                { $max: { seq } },
                { upsert: true }
            );
        }
        return res.status(200).json({
            status: true,
            message: missing.length ? `تم ترقيم ${missing.length} فاتورة` : 'كل الفواتير مرقّمة بالفعل',
            data: { numbered: missing.length, lastNumber: seq },
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// إعادة المحاولة تلقائيًا عند تعارض الكتابة على مسارات المعاملات
exports.addSaleInvoice = withTransactionRetry(exports.addSaleInvoice);
exports.updateSaleInvoice = withTransactionRetry(exports.updateSaleInvoice);
exports.deleteSaleInvoice = withTransactionRetry(exports.deleteSaleInvoice);
exports.addSaleInvoicePayment = withTransactionRetry(exports.addSaleInvoicePayment);
exports.addGroupPayment = withTransactionRetry(exports.addGroupPayment);
exports.addSaleInvoiceGroup = withTransactionRetry(exports.addSaleInvoiceGroup);
