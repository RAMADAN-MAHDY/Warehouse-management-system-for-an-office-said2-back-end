const mongoose = require('mongoose');
const TreasuryAccount = require('../models/TreasuryAccount');
const TreasuryEntry = require('../models/TreasuryEntry');
const exportExcel = require('../utils/exportExcel');
const { round2 } = require('../utils/money');

/**
 * كل الدوال هنا بتشتغل جوه شركة واحدة بس (req.customerId).
 * أي معرّف جاي من الواجهة بيتأكد إنه تابع لنفس الشركة قبل أي تعديل.
 */

const badId = (res, message = 'المعرّف غير صالح') =>
    res.status(400).json({ status: false, message, data: null });

// مجاميع القبض والصرف لكل صندوق (الحركات الملغية مستبعدة)
const totalsByAccount = async (customerId) => {
    const rows = await TreasuryEntry.aggregate([
        { $match: { customerId, status: 'active' } },
        {
            $group: {
                _id: { accountId: '$accountId', direction: '$direction' },
                total: { $sum: '$amount' },
            },
        },
    ]);

    const map = {};
    rows.forEach((row) => {
        const id = String(row._id.accountId);
        if (!map[id]) map[id] = { in: 0, out: 0 };
        map[id][row._id.direction] = round2(row.total);
    });
    return map;
};

// فلتر الحركات المشترك بين العرض والتصدير
const buildEntriesFilter = (req) => {
    const filter = { customerId: req.customerId };
    const { accountId, direction, method, referenceType, from, to, search } = req.query;

    if (accountId) {
        if (!mongoose.Types.ObjectId.isValid(String(accountId))) return null;
        filter.accountId = accountId;
    }
    if (direction && ['in', 'out'].includes(direction)) filter.direction = direction;
    if (method) filter.method = method;
    if (referenceType) filter.referenceType = referenceType;

    if (from || to) {
        filter.date = {};
        if (from) filter.date.$gte = new Date(from);
        if (to) {
            // آخر اليوم المختار نفسه
            const end = new Date(to);
            end.setHours(23, 59, 59, 999);
            filter.date.$lte = end;
        }
    }

    if (search && String(search).trim()) {
        const term = String(search).trim();
        filter.$or = [
            { description: { $regex: term, $options: 'i' } },
            { referenceLabel: { $regex: term, $options: 'i' } },
        ];
    }

    return filter;
};

const listAccounts = async (req, res) => {
    try {
        const includeClosed = String(req.query.includeClosed || '') === 'true';
        const query = { customerId: req.customerId };
        if (!includeClosed) query.isActive = true;

        const accounts = await TreasuryAccount.find(query).sort({ createdAt: 1 }).lean();
        const totals = await totalsByAccount(req.customerId);

        const data = accounts.map((account) => {
            const sums = totals[String(account._id)] || { in: 0, out: 0 };
            const balance = round2(Number(account.openingBalance || 0) + sums.in - sums.out);
            return {
                ...account,
                totalIn: sums.in,
                totalOut: sums.out,
                balance,
            };
        });

        res.status(200).json({ status: true, message: 'تم جلب الحسابات', data });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

const createAccount = async (req, res) => {
    try {
        const { name, type = 'cash', openingBalance = 0, note = null } = req.body;

        const exists = await TreasuryAccount.findOne({
            customerId: req.customerId,
            name: String(name).trim(),
        }).lean();
        if (exists) {
            return res.status(400).json({
                status: false,
                message: 'فيه صندوق بنفس الاسم بالفعل',
                data: null,
            });
        }

        const account = await TreasuryAccount.create({
            customerId: req.customerId,
            name: String(name).trim(),
            type,
            openingBalance: round2(openingBalance),
            note,
            createdBy: req.user?._id || null,
        });

        res.status(201).json({ status: true, message: 'تم إنشاء الصندوق', data: account });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

const updateAccount = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) return badId(res);

        const account = await TreasuryAccount.findOne({ _id: id, customerId: req.customerId });
        if (!account) {
            return res.status(404).json({ status: false, message: 'الصندوق غير موجود', data: null });
        }

        const { name, type, openingBalance, note } = req.body;

        if (name && String(name).trim() !== account.name) {
            const dup = await TreasuryAccount.findOne({
                customerId: req.customerId,
                name: String(name).trim(),
                _id: { $ne: account._id },
            }).lean();
            if (dup) {
                return res.status(400).json({ status: false, message: 'فيه صندوق بنفس الاسم بالفعل', data: null });
            }
            account.name = String(name).trim();
        }

        if (type) account.type = type;
        if (openingBalance !== undefined) account.openingBalance = round2(openingBalance);
        if (note !== undefined) account.note = note;

        await account.save();
        res.status(200).json({ status: true, message: 'تم تعديل الصندوق', data: account });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// حذف صندوق: مسموح بس لو مفيش عليه أي حركة نشطة (يعني اتمسحت حركاته أو ملغية)
const deleteAccount = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) return badId(res);

        const account = await TreasuryAccount.findOne({ _id: id, customerId: req.customerId });
        if (!account) {
            return res.status(404).json({ status: false, message: 'الصندوق غير موجود', data: null });
        }

        const activeEntries = await TreasuryEntry.countDocuments({
            customerId: req.customerId,
            accountId: account._id,
            status: 'active',
        });
        if (activeEntries > 0) {
            return res.status(400).json({
                status: false,
                message: 'ما ينفعش تحذف صندوق فيه حركات سارية — الغي الحركات الأول',
                data: null,
            });
        }

        // بنشيل الحركات الملغية مع الصندوق لأنه اتحذف بالكامل
        await TreasuryEntry.deleteMany({ customerId: req.customerId, accountId: account._id });
        await TreasuryAccount.deleteOne({ _id: account._id, customerId: req.customerId });

        res.status(200).json({ status: true, message: 'تم حذف الصندوق', data: { _id: account._id } });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// قفل الصندوق: مسموح بس لو رصيده صفر، عشان ما يختفيش فلوس من الخزينة
const setAccountState = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) return badId(res);

        const account = await TreasuryAccount.findOne({ _id: id, customerId: req.customerId });
        if (!account) {
            return res.status(404).json({ status: false, message: 'الصندوق غير موجود', data: null });
        }

        const open = String(req.path).endsWith('/open');

        if (!open) {
            const totals = await totalsByAccount(req.customerId);
            const sums = totals[String(account._id)] || { in: 0, out: 0 };
            const balance = round2(Number(account.openingBalance || 0) + sums.in - sums.out);
            if (balance !== 0) {
                return res.status(400).json({
                    status: false,
                    message: `ما ينفعش تقفل صندوق رصيده ${balance} — لازم الرصيد يكون صفر الأول`,
                    data: null,
                });
            }
        }

        account.isActive = open;
        await account.save();

        res.status(200).json({
            status: true,
            message: open ? 'تم فتح الصندوق' : 'تم قفل الصندوق',
            data: account,
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

const listEntries = async (req, res) => {
    try {
        const filter = buildEntriesFilter(req);
        if (!filter) return badId(res, 'الصندوق غير صالح');

        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 20));

        const [entries, total, totals] = await Promise.all([
            TreasuryEntry.find(filter)
                .populate('accountId', 'name type')
                .sort({ date: -1, createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            TreasuryEntry.countDocuments(filter),
            TreasuryEntry.aggregate([
                { $match: { ...filter, status: 'active' } },
                { $group: { _id: '$direction', total: { $sum: '$amount' } } },
            ]),
        ]);

        const totalIn = round2(totals.find((t) => t._id === 'in')?.total || 0);
        const totalOut = round2(totals.find((t) => t._id === 'out')?.total || 0);

        res.status(200).json({
            status: true,
            message: 'تم جلب حركات الخزينة',
            data: entries,
            totals: { totalIn, totalOut, net: round2(totalIn - totalOut) },
            pagination: { total, page, limit, totalPages: Math.ceil(total / limit) || 1 },
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

const createEntry = async (req, res) => {
    try {
        const { accountId, direction, amount, method = 'cash', date, description, clientId, supplierId } = req.body;

        if (!mongoose.Types.ObjectId.isValid(String(accountId))) return badId(res, 'الصندوق غير صالح');

        const account = await TreasuryAccount.findOne({
            _id: accountId,
            customerId: req.customerId,
            isActive: true,
        }).lean();
        if (!account) {
            return res.status(404).json({ status: false, message: 'الصندوق غير موجود أو مقفول', data: null });
        }

        const entry = await TreasuryEntry.create({
            customerId: req.customerId,
            accountId: account._id,
            direction,
            amount: round2(amount),
            method,
            date: date ? new Date(date) : new Date(),
            description,
            referenceType: 'manual',
            clientId: clientId || null,
            supplierId: supplierId || null,
            createdBy: req.user?._id || null,
        });

        res.status(201).json({ status: true, message: 'تم تسجيل الحركة', data: entry });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// إلغاء حركة: اليدوية والتحويل بس. المرتبطة بمستند بتتلغي من المستند نفسه
const voidEntry = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) return badId(res);

        const entry = await TreasuryEntry.findOne({ _id: id, customerId: req.customerId });
        if (!entry) {
            return res.status(404).json({ status: false, message: 'الحركة غير موجودة', data: null });
        }
        if (entry.status === 'voided') {
            return res.status(400).json({ status: false, message: 'الحركة ملغية بالفعل', data: null });
        }
        if (!['manual', 'transfer'].includes(entry.referenceType)) {
            return res.status(400).json({
                status: false,
                message: 'الحركة دي مرتبطة بمستند، لازم تتلغي من المستند نفسه',
                data: null,
            });
        }

        entry.status = 'voided';
        entry.voidedAt = new Date();
        entry.voidedBy = req.user?._id || null;
        entry.voidReason = req.body.reason;
        await entry.save();

        res.status(200).json({ status: true, message: 'تم إلغاء الحركة', data: entry });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// تحويل بين صندوقين: حركتين بنفس الرقم، ما بيأثرش على الأرباح
const createTransfer = async (req, res) => {
    const session = await mongoose.startSession();
    try {
        const { fromAccountId, toAccountId, amount, date, description } = req.body;

        if (String(fromAccountId) === String(toAccountId)) {
            return res.status(400).json({ status: false, message: 'لازم تختار صندوقين مختلفين', data: null });
        }
        if (![fromAccountId, toAccountId].every((v) => mongoose.Types.ObjectId.isValid(String(v)))) {
            return badId(res, 'الصندوق غير صالح');
        }

        const accounts = await TreasuryAccount.find({
            _id: { $in: [fromAccountId, toAccountId] },
            customerId: req.customerId,
            isActive: true,
        }).lean();

        if (accounts.length !== 2) {
            return res.status(404).json({
                status: false,
                message: 'لازم الصندوقين يكونوا موجودين ومفتوحين',
                data: null,
            });
        }

        const fromAccount = accounts.find((a) => String(a._id) === String(fromAccountId));
        const toAccount = accounts.find((a) => String(a._id) === String(toAccountId));
        const value = round2(amount);
        const transferGroupId = new mongoose.Types.ObjectId().toHexString();
        const when = date ? new Date(date) : new Date();
        const label = `تحويل من ${fromAccount.name} إلى ${toAccount.name}`;

        const docs = [
            {
                customerId: req.customerId,
                accountId: fromAccount._id,
                direction: 'out',
                amount: value,
                method: 'transfer',
                date: when,
                description: description || label,
                referenceType: 'transfer',
                referenceLabel: label,
                transferGroupId,
                createdBy: req.user?._id || null,
            },
            {
                customerId: req.customerId,
                accountId: toAccount._id,
                direction: 'in',
                amount: value,
                method: 'transfer',
                date: when,
                description: description || label,
                referenceType: 'transfer',
                referenceLabel: label,
                transferGroupId,
                createdBy: req.user?._id || null,
            },
        ];

        const created = await TreasuryEntry.insertMany(docs);

        res.status(201).json({
            status: true,
            message: 'تم تسجيل التحويل',
            data: { transferGroupId, entries: created },
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    } finally {
        try {
            session.endSession();
        } catch (_) {}
    }
};

const voidTransfer = async (req, res) => {
    try {
        const { groupId } = req.params;
        const result = await TreasuryEntry.updateMany(
            {
                customerId: req.customerId,
                transferGroupId: String(groupId),
                status: 'active',
            },
            {
                $set: {
                    status: 'voided',
                    voidedAt: new Date(),
                    voidedBy: req.user?._id || null,
                    voidReason: req.body.reason,
                },
            }
        );

        if (!result.modifiedCount) {
            return res.status(404).json({ status: false, message: 'التحويل غير موجود أو ملغي', data: null });
        }

        res.status(200).json({ status: true, message: 'تم إلغاء التحويل', data: { modified: result.modifiedCount } });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// ملخص سريع لكروت أعلى الصفحة
const getSummary = async (req, res) => {
    try {
        const accounts = await TreasuryAccount.find({ customerId: req.customerId, isActive: true }).lean();
        const totals = await totalsByAccount(req.customerId);

        let cash = 0;
        let bank = 0;
        accounts.forEach((account) => {
            const sums = totals[String(account._id)] || { in: 0, out: 0 };
            const balance = round2(Number(account.openingBalance || 0) + sums.in - sums.out);
            if (account.type === 'bank') bank = round2(bank + balance);
            else cash = round2(cash + balance);
        });

        const now = new Date();
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const monthRows = await TreasuryEntry.aggregate([
            { $match: { customerId: req.customerId, status: 'active', date: { $gte: monthStart } } },
            { $group: { _id: '$direction', total: { $sum: '$amount' } } },
        ]);

        const monthIn = round2(monthRows.find((r) => r._id === 'in')?.total || 0);
        const monthOut = round2(monthRows.find((r) => r._id === 'out')?.total || 0);

        res.status(200).json({
            status: true,
            message: 'ملخص الخزينة',
            data: {
                cash,
                bank,
                total: round2(cash + bank),
                accountsCount: accounts.length,
                monthIn,
                monthOut,
                monthNet: round2(monthIn - monthOut),
            },
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// تصدير الحركات اللي مطابقة للفلتر الحالي
const exportEntries = async (req, res) => {
    try {
        const filter = buildEntriesFilter(req);
        if (!filter) return badId(res, 'الصندوق غير صالح');

        const entries = await TreasuryEntry.find(filter)
            .populate('accountId', 'name')
            .sort({ date: -1, createdAt: -1 })
            .limit(5000)
            .lean();

        const rows = entries.map((entry) => ({
            'التاريخ': new Date(entry.date).toISOString().slice(0, 10),
            'الصندوق': entry.accountId?.name || '-',
            'النوع': entry.direction === 'in' ? 'قبض' : 'صرف',
            'المبلغ': entry.amount,
            'طريقة الدفع': entry.method,
            'البيان': entry.description,
            'المستند': entry.referenceLabel || '-',
            'الحالة': entry.status === 'active' ? 'سارية' : 'ملغية',
        }));

        const buffer = exportExcel(rows, 'الخزينة');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=treasury.xlsx');
        return res.send(buffer);
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

module.exports = {
    listAccounts,
    createAccount,
    updateAccount,
    setAccountState,
    deleteAccount,
    listEntries,
    createEntry,
    voidEntry,
    createTransfer,
    voidTransfer,
    getSummary,
    exportEntries,
};
