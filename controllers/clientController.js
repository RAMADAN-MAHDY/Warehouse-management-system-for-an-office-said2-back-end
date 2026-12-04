const mongoose = require('mongoose');
const { cleanSearch, containsRegex } = require('../utils/search');
const Client = require('../models/Client');
const SaleInvoice = require('../models/SaleInvoice');
const Return = require('../models/Return');
const { round2 } = require('../utils/money');

const normalizeName = (value) => {
    const str = String(value || '').trim();
    if (!str) return '';
    return str.replace(/\s+/g, ' ').toLowerCase();
};

exports.listClients = async (req, res) => {
    try {
        const { page = 1, limit = 20, search = '', includeInactive = 'false' } = req.query;
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));

        const filter = { customerId: req.customerId };
        if (includeInactive !== 'true') {
            filter.isActive = true;
        }
        if (typeof search === 'string' && search) {
            const q = normalizeName(cleanSearch(search));
            if (q) filter.nameNormalized = containsRegex(q);
        }

        const [data, total] = await Promise.all([
            Client.find(filter)
                .sort({ createdAt: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            Client.countDocuments(filter)
        ]);

        return res.status(200).json({
            status: true,
            message: 'قائمة العملاء',
            data,
            pagination: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages: Math.ceil(total / limitNum)
            }
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getClient = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'العميل المختار غير صالح', data: null });
        }

        const doc = await Client.findOne({ _id: id, customerId: req.customerId }).lean();
        if (!doc) {
            return res.status(404).json({ status: false, message: 'العميل غير موجود', data: null });
        }

        return res.status(200).json({ status: true, message: 'بيانات العميل', data: doc });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.createClient = async (req, res) => {
    try {
        const { name, phone, email, address } = req.body;

        // Auto-generate client code: CLI-0001, CLI-0002, etc.
        const count = await Client.countDocuments({ customerId: req.customerId });
        const nextCodeNumber = count + 1;
        const code = `CLI-${String(nextCodeNumber).padStart(4, '0')}`;

        const doc = await Client.create({
            customerId: req.customerId,
            code,
            name,
            phone,
            email,
            address,
            isActive: true
        });

        return res.status(201).json({ status: true, message: 'تم إضافة العميل بنجاح', data: doc });
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(409).json({ status: false, message: 'هذا العميل أو الكود موجود بالفعل', data: null });
        }
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.updateClient = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'العميل المختار غير صالح', data: null });
        }

        const doc = await Client.findOne({ _id: id, customerId: req.customerId });
        if (!doc) {
            return res.status(404).json({ status: false, message: 'العميل غير موجود', data: null });
        }

        const { name, phone, email, address, isActive } = req.body;
        if (name !== undefined) doc.name = name;
        if (phone !== undefined) doc.phone = phone;
        if (email !== undefined) doc.email = email;
        if (address !== undefined) doc.address = address;
        if (isActive !== undefined) doc.isActive = isActive;
        if (doc.isActive) doc.deletedAt = undefined;

        await doc.save();

        return res.status(200).json({ status: true, message: 'تم تحديث بيانات العميل بنجاح', data: doc });
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(409).json({ status: false, message: 'اسم العميل مستخدم بالفعل', data: null });
        }
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.deleteClient = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'العميل المختار غير صالح', data: null });
        }

        const doc = await Client.findOne({ _id: id, customerId: req.customerId });
        if (!doc) {
            return res.status(404).json({ status: false, message: 'العميل غير موجود', data: null });
        }

        doc.isActive = false;
        doc.deletedAt = new Date();
        await doc.save();

        return res.status(200).json({ status: true, message: 'تم تعطيل العميل بنجاح', data: doc });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getClientBalance = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'العميل المختار غير صالح', data: null });
        }

        const client = await Client.findOne({ _id: id, customerId: req.customerId }).lean();
        if (!client) {
            return res.status(404).json({ status: false, message: 'العميل غير موجود', data: null });
        }

        // Aggregate financial summary
        const summary = await SaleInvoice.aggregate([
            { $match: { clientId: new mongoose.Types.ObjectId(id), customerId: req.customerId } },
            {
                $group: {
                    _id: null,
                    totalInvoiced: { $sum: '$total' },
                    totalPaid: { $sum: { $ifNull: ['$paidAmount', 0] } },
                    // الفاتورة المتعددة الأصناف = فاتورة واحدة
                    invoices: { $addToSet: { $ifNull: ['$invoiceGroupId', { $toString: '$_id' }] } }
                }
            },
            { $project: { totalInvoiced: 1, totalPaid: 1, invoiceCount: { $size: '$invoices' } } }
        ]);

        // إجمالي المرتجعات على فواتير هذا العميل (تُخصم من الرصيد)
        const returnsAgg = await Return.aggregate([
            {
                $lookup: {
                    from: 'saleinvoices',
                    localField: 'saleInvoiceId',
                    foreignField: '_id',
                    as: 'invoice'
                }
            },
            { $unwind: '$invoice' },
            {
                $match: {
                    'invoice.clientId': new mongoose.Types.ObjectId(id),
                    'invoice.customerId': req.customerId
                }
            },
            { $group: { _id: null, total: { $sum: '$total' } } }
        ]);

        const { page = 1, limit = 10 } = req.query;
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(50, Math.max(1, parseInt(limit)));

        const [invoices, totalCount] = await Promise.all([
            SaleInvoice.find({ clientId: id, customerId: req.customerId })
                .sort({ createdAt: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            SaleInvoice.countDocuments({ clientId: id, customerId: req.customerId })
        ]);

        const fin = summary[0] || { totalInvoiced: 0, totalPaid: 0, invoiceCount: 0 };
        const totalReturns = round2(returnsAgg[0]?.total || 0);
        const netInvoiced = round2(fin.totalInvoiced - totalReturns);
        const totalRemaining = round2(netInvoiced - fin.totalPaid);

        return res.status(200).json({
            status: true,
            message: 'رصيد العميل',
            data: {
                client,
                balance: {
                    totalInvoiced: round2(fin.totalInvoiced),
                    totalReturns,
                    netInvoiced,
                    totalPaid: round2(fin.totalPaid),
                    totalRemaining,
                    invoiceCount: fin.invoiceCount
                },
                invoices: invoices.map((inv) => ({
                    ...inv,
                    total: round2(inv.total),
                    paidAmount: round2(inv.paidAmount || 0),
                    returnedQuantity: round2(inv.returnedQuantity || 0),
                    returnedAmount: round2(inv.returnedAmount || 0),
                    netTotal: round2(Number(inv.total || 0) - Number(inv.returnedAmount || 0)),
                    remainingAmount: round2(
                        Number(inv.total || 0) - Number(inv.paidAmount || 0) - Number(inv.returnedAmount || 0)
                    )
                })),
                pagination: {
                    total: totalCount,
                    page: pageNum,
                    limit: limitNum,
                    totalPages: Math.ceil(totalCount / limitNum)
                }
            }
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

/**
 * جلب سجل جميع التحصيلات والدفعات الخاصة بالعميل من AuditLog
 * GET /api/clients/:id/payments
 */
exports.getClientPayments = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'العميل المختار غير صالح', data: null });
        }

        const client = await Client.findOne({ _id: id, customerId: req.customerId }).lean();
        if (!client) {
            return res.status(404).json({ status: false, message: 'العميل غير موجود', data: null });
        }

        const AuditLog = mongoose.model('AuditLog');
        
        // 1. جلب فواتير العميل
        const clientInvoices = await SaleInvoice.find({ clientId: id, customerId: req.customerId })
            .select('_id modelNumber name price quantity total paidAmount paymentStatus createdAt invoiceGroupId')
            .lean();

        if (clientInvoices.length === 0) {
            return res.status(200).json({
                status: true,
                message: 'مدفوعات العميل',
                data: []
            });
        }

        const invoiceMap = {};
        const invoiceIds = clientInvoices.map(inv => {
            invoiceMap[inv._id.toString()] = inv;
            return inv._id;
        });

        // 2. البحث في AuditLog عن عمليات التحصيل
        const logs = await AuditLog.find({
            customerId: req.customerId,
            referenceType: 'SALE_INVOICE',
            referenceId: { $in: invoiceIds },
            action: 'sale_invoice_payment'
        })
            .sort({ createdAt: -1 })
            .lean();

        // 3. تركيب البيانات مع إرفاق تفاصيل الصنف/الفاتورة
        const payments = logs.map(log => {
            const inv = invoiceMap[log.referenceId?.toString()] || {};
            return {
                _id: log._id,
                date: log.at || log.createdAt,
                amount: log.details?.amount || 0,
                method: log.details?.method || 'cash',
                referenceNumber: log.details?.referenceNumber || null,
                note: log.details?.note || null,
                performedBy: log.performedBy || 'النظام',
                invoiceId: log.referenceId,
                modelNumber: inv.modelNumber || '-',
                itemName: inv.name || '-',
                invoiceGroupId: inv.invoiceGroupId || null
            };
        });

        return res.status(200).json({
            status: true,
            message: 'مدفوعات العميل',
            data: payments
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

