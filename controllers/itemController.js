const mongoose = require('mongoose');
const Item = require('../models/Item');
const { round2 } = require('../utils/money');
const Purchase = require('../models/Purchase');
const exportExcel = require('../utils/exportExcel');
const Expense = require('../models/Expense');
const SaleInvoice = require('../models/SaleInvoice');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const StockMovement = require('../models/StockMovement');
const Return = require('../models/Return');
const { applyAdjustmentToItem } = require('./inventoryAdjustmentController');
const { cleanSearch, containsRegex } = require('../utils/search');
const { voidEntriesByReferenceSafe } = require('../utils/treasury');

// فلتر الأرشيف: القايمة العادية بتستثني المؤرشف، وفلتر «المؤرشف» بيجيب المؤرشف بس
const archivedFilter = (archived) => (archived === 'true' ? { archived: true } : { archived: { $ne: true } });

// حذف عنصر من قاعدة البيانات
exports.deleteItem = async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
        }
        // تأكد من أن العنصر ينتمي لنفس العميل
        const existing = await Item.findOne({ _id: req.params.id, customerId: req.customerId }).lean();
        if (!existing) return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });

        // صنف عليه حركة (بيع، شراء، مرتجع، حركة مخزون) مايتحذفش نهائيًا عشان الفواتير ماتتعلقش في الهوا
        const [hasSales, hasPurchases, hasReturns, hasMovements] = await Promise.all([
            SaleInvoice.exists({ customerId: req.customerId, modelNumber: existing.modelNumber }),
            PurchaseInvoice.exists({ customerId: req.customerId, 'items.itemId': existing._id }),
            Return.exists({ customerId: req.customerId, itemId: existing._id }),
            StockMovement.exists({ customerId: req.customerId, itemId: existing._id }),
        ]);
        if (hasSales || hasPurchases || hasReturns || hasMovements) {
            return res.status(409).json({
                status: false,
                message: 'لا يمكن حذف الصنف لأن عليه حركة (فواتير بيع أو شراء أو مرتجعات أو حركات مخزون). الصنف اللي عليه حركة بيفضل محفوظ عشان سجلاتك تفضل سليمة.',
                data: null
            });
        }

        await Item.deleteOne({ _id: existing._id, customerId: req.customerId });
        res.status(200).json({ status: true, message: 'تم حذف الصنف', data: null });
    } catch (error) {
        console.error('Delete Item Error:', error);
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// أرشفة الصنف: بيختفي من القوايم والعمليات الجديدة، وحركاته وتقاريره القديمة بتفضل زي ما هي
exports.archiveItem = async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
        }
        const item = await Item.findOneAndUpdate(
            { _id: req.params.id, customerId: req.customerId },
            { archived: true, archivedAt: new Date() },
            { new: true }
        );
        if (!item) return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });
        res.status(200).json({ status: true, message: 'تم أرشفة الصنف', data: item });
    } catch (error) {
        console.error('Archive Item Error:', error);
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// إرجاع الصنف من الأرشيف
exports.restoreItem = async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
        }
        const item = await Item.findOneAndUpdate(
            { _id: req.params.id, customerId: req.customerId },
            { archived: false, archivedAt: null },
            { new: true }
        );
        if (!item) return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });
        res.status(200).json({ status: true, message: 'تم إرجاع الصنف', data: item });
    } catch (error) {
        console.error('Restore Item Error:', error);
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getAllItems = async (req, res) => {
    try {
        const { page = 1, limit = 10, lowStock } = req.query;
        if (lowStock === 'true') {
            return exports.getLowStockItems(req, res);
        }
        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 10));
        const skip = (pageNum - 1) * limitNum;
        const baseFilter = { customerId: req.customerId, ...archivedFilter(req.query.archived) };
        const filter = { ...baseFilter };

        const q = cleanSearch(req.query.search);
        if (q) {
            const rx = containsRegex(q);
            filter.$or = [{ name: rx }, { modelNumber: rx }];
        }

        const total = await Item.countDocuments(filter);
        const stats = await Item.aggregate([
            { $match: baseFilter },
            { $group: { _id: null, totalValue: { $sum: { $multiply: ["$price", "$quantity"] } } } }
        ]);
        const totalInventoryValue = stats[0]?.totalValue || 0;

        const items = await Item.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limitNum)
            .lean();

        res.status(200).json({
            status: true,
            message: 'تم جلب الأصناف',
            data: items,
            totalInventoryValue,
            pagination: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages: Math.ceil(total / limitNum) || 1
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// تقرير تكرار أرقام الموديل جوه الشركة (قراءة فقط)
// بيستخدم قبل تفعيل الفهرس الفريد عشان صاحب الشركة يشوف التكرارات الموجودة الأول
exports.getDuplicateModelNumbers = async (req, res) => {
    try {
        const rows = await Item.aggregate([
            { $match: { customerId: req.customerId } },
            {
                $group: {
                    _id: '$modelNumber',
                    count: { $sum: 1 },
                    items: {
                        $push: {
                            id: '$_id',
                            name: '$name',
                            archived: '$archived',
                            quantity: '$quantity',
                            createdAt: '$createdAt',
                        },
                    },
                },
            },
            { $match: { count: { $gt: 1 } } },
            { $sort: { count: -1, _id: 1 } },
        ]);
        const data = rows.map((r) => ({ modelNumber: r._id, count: r.count, items: r.items }));
        return res.status(200).json({ status: true, message: 'تقرير تكرار أرقام الموديل', data });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// تفعيل الفهرس الفريد على (customerId + modelNumber)
// مش بيتفعل تلقائي: لازم طلب من صاحب الشركة، ولو فيه تكرار بيرفض ويرجع القايمة من غير أي تعديل في الداتا
exports.enableModelUniqueIndex = async (req, res) => {
    try {
        const duplicates = await Item.aggregate([
            { $match: { customerId: req.customerId } },
            { $group: { _id: '$modelNumber', count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $sort: { count: -1, _id: 1 } },
        ]);

        if (duplicates.length > 0) {
            return res.status(409).json({
                status: false,
                message: `مش ممكن تفعيل الفهرس الفريد: فيه ${duplicates.length} رقم موديل متكرر جوه الشركة. راجع التكرارات الأول.`,
                data: duplicates.map((d) => ({ modelNumber: d._id, count: d.count })),
            });
        }

        const indexes = await Item.collection.indexes();
        const existing = indexes.find(
            (ix) => ix.key && ix.key.customerId === 1 && ix.key.modelNumber === 1 && ix.unique
        );
        if (existing) {
            return res.status(200).json({ status: true, message: 'الفهرس الفريد مفعّل بالفعل', data: { index: existing.name } });
        }

        const name = await Item.collection.createIndex(
            { customerId: 1, modelNumber: 1 },
            { unique: true, name: 'uniq_customer_modelNumber' }
        );
        return res.status(200).json({ status: true, message: 'تم تفعيل الفهرس الفريد على رقم الموديل', data: { index: name } });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getLowStockItems = async (req, res) => {
    try {
        const { page = 1, limit = 10, category, minDeficit, maxDeficit } = req.query;

        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
        const skip = (pageNum - 1) * limitNum;

        const match = { customerId: req.customerId, archived: { $ne: true } };
        if (category) {
            const raw = String(category).trim();
            const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
            if (parts.length > 1) match.category = { $in: parts };
            else match.category = raw;
        }

        const minDef = minDeficit !== undefined && minDeficit !== '' ? Number(minDeficit) : undefined;
        const maxDef = maxDeficit !== undefined && maxDeficit !== '' ? Number(maxDeficit) : undefined;

        const basePipeline = [
            { $match: match },
            {
                $addFields: {
                    minQuantityResolved: { $ifNull: ['$minQuantity', 5] },
                }
            },
            {
                $addFields: {
                    deficit: { $subtract: ['$minQuantityResolved', '$quantity'] },
                    isLowStock: { $lt: ['$quantity', '$minQuantityResolved'] }
                }
            },
            { $match: { isLowStock: true } }
        ];

        if (Number.isFinite(minDef) || Number.isFinite(maxDef)) {
            const deficitFilter = {};
            if (Number.isFinite(minDef)) deficitFilter.$gte = minDef;
            if (Number.isFinite(maxDef)) deficitFilter.$lte = maxDef;
            basePipeline.push({ $match: { deficit: deficitFilter } });
        }

        const [result] = await Item.aggregate([
            ...basePipeline,
            {
                $facet: {
                    data: [
                        { $sort: { deficit: -1, quantity: 1, createdAt: -1 } },
                        { $skip: skip },
                        { $limit: limitNum },
                        { $project: { minQuantityResolved: 0, isLowStock: 0 } }
                    ],
                    meta: [{ $count: 'total' }]
                }
            }
        ]);

        const total = result?.meta?.[0]?.total || 0;
        const data = result?.data || [];

        return res.status(200).json({
            status: true,
            message: 'أصناف منخفضة المخزون',
            data,
            pagination: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages: Math.ceil(total / limitNum) || 1
            }
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.searchItems = async (req, res) => {
    try {
        const { search: q } = req.query;
        const items = await Item.find({
            customerId: req.customerId,
            ...archivedFilter(req.query.archived),
            $or: [
                { modelNumber: { $regex: q, $options: 'i' } },
                { name: { $regex: q, $options: 'i' } },
                { customer: { $regex: q, $options: 'i' } },
            ],
        }).lean();
        res.status(200).json({ status: true, message: 'نتائج البحث', data: items });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// سبب التسوية التلقائية لما الصنف يتضاف بكمية (نفس الاسم الموجود في شاشة تسوية المخزون)
const OPENING_BALANCE_REASON = 'رصيد افتتاحي';

exports.addItem = async (req, res) => {
    const { modelNumber, name, quantity, price, customer, costPrice, minQuantity, category } = req.body;
    // الكمية اختيارية: لو مااتبعتتش أو صفر الصنف بيتضاف بصفر ومن غير أي حركة
    const openingQty = Number(quantity) > 0 ? Number(quantity) : 0;
    const itemData = {
        modelNumber,
        name,
        quantity: 0, // الكمية بتدخل من التسوية بس، عشان كل كمية يبقى لها حركة وسبب
        price: round2(price),
        costPrice: round2(costPrice || 0),
        customer,
        minQuantity: minQuantity ?? 5,
        category: category || undefined,
        customerId: req.customerId // customerId تلقائي من بيانات المستخدم المسجّل
    };
    const adjustmentInput = (item) => ({
        item,
        delta: openingQty,
        unitCost: item.costPrice,
        reason: OPENING_BALANCE_REASON,
        userId: req.user?._id,
    });

    const respond = async (itemId) => {
        const fullItem = await Item.findById(itemId).lean();
        return res.status(201).json({ status: true, message: 'تم إضافة الصنف بنجاح', data: fullItem });
    };

    try {
        // الموديل هو مفتاح الصنف في الفواتير، فلازم يكون فريد جوه الشركة
        const duplicate = await Item.findOne({ customerId: req.customerId, modelNumber: itemData.modelNumber })
            .select('name modelNumber')
            .lean();
        if (duplicate) {
            return res.status(409).json({
                status: false,
                message: `في صنف تاني بنفس رقم الموديل (${duplicate.modelNumber}) واسمه "${duplicate.name}". رقم الموديل لازم يكون مختلف لكل صنف.`,
                data: null
            });
        }

        // من غير كمية: إنشاء عادي
        if (openingQty === 0) {
            const item = await Item.create(itemData);
            return await respond(item._id);
        }

        // بكمية: الصنف + التسوية في معاملة واحدة (يا كله يا مفيش)
        const session = await mongoose.startSession();
        try {
            let itemId;
            await session.withTransaction(async () => {
                const [item] = await Item.create([itemData], { session });
                await applyAdjustmentToItem(adjustmentInput(item), session);
                itemId = item._id;
            });
            return await respond(itemId);
        } catch (txError) {
            const msg = String(txError?.message || '');
            if (!(msg.includes('Transaction numbers are only allowed') || msg.includes('replica set'))) throw txError;
            // بيئة من غير replica set (تطوير محلي): نفّذ بالتتابع، ولو التسوية فشلت نمسح الصنف
            const item = await Item.create(itemData);
            try {
                await applyAdjustmentToItem(adjustmentInput(item));
            } catch (adjError) {
                await Item.deleteOne({ _id: item._id });
                throw adjError;
            }
            return await respond(item._id);
        } finally {
            session.endSession();
        }
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.updateItem = async (req, res) => {
    try {
        const { modelNumber, name, quantity, price, customer, costPrice, minQuantity, category } = req.body;
        const updateFields = {};
        if (quantity !== undefined) {
            // الكمية لا تتغير من تعديل الصنف: فقط من فاتورة شراء أو تسوية مخزون (عشان كل تغيير له حركة وسبب)
            const current = await Item.findOne({ _id: req.params.id, customerId: req.customerId }).select('quantity').lean();
            if (current && Number(current.quantity) !== Number(quantity)) {
                return res.status(400).json({
                    status: false,
                    message: 'لا يمكن تعديل الكمية من شاشة تعديل الصنف. الكمية بتتغير من فاتورة شراء أو من تسوية المخزون، عشان كل تغيير يتسجل له حركة وسبب.',
                    data: null
                });
            }
        }
        if (modelNumber !== undefined) {
            // منع تغيير الموديل لموديل موجود بالفعل في نفس الشركة
            const duplicate = await Item.findOne({
                customerId: req.customerId,
                modelNumber,
                _id: { $ne: req.params.id }
            })
                .select('name modelNumber')
                .lean();
            if (duplicate) {
                return res.status(409).json({
                    status: false,
                    message: `في صنف تاني بنفس رقم الموديل (${duplicate.modelNumber}) واسمه "${duplicate.name}". رقم الموديل لازم يكون مختلف لكل صنف.`,
                    data: null
                });
            }
            updateFields.modelNumber = modelNumber;
        }
        if (name !== undefined) updateFields.name = name;
        if (price !== undefined) updateFields.price = round2(price);
        if (customer !== undefined) updateFields.customer = customer;
        if (costPrice !== undefined) updateFields.costPrice = round2(costPrice);
        if (minQuantity !== undefined) updateFields.minQuantity = minQuantity;
        if (category !== undefined) updateFields.category = category || undefined;
        // التحقق من ملكية العنصر وتحديثه
        const item = await Item.findOneAndUpdate(
            { _id: req.params.id, customerId: req.customerId },
            updateFields,
            { new: true }
        );
        if (!item) return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });
        res.status(200).json({ status: true, message: 'تم تحديث الصنف بنجاح', data: item });
    } catch (error) {
        console.error('Update Item Error:', error);
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.exportToExcel = async (req, res) => {
    try {
        const items = await Item.find({ customerId: req.customerId, archived: { $ne: true } }).lean();
        
        if (!items || items.length === 0) {
            return res.status(404).json({ status: false, message: 'لا توجد بيانات لتصديرها' });
        }

        // Prepare data for Excel
        const data = items.map(item => ({
            'اسم الصنف': item.name || 'N/A',
            'رقم الموديل': item.modelNumber || 'N/A',
            'الكمية': item.quantity || 0,
            'الحد الأدنى': item.minQuantity ?? 5,
            'الفئة': item.category || '',
            'السعر': item.price || 0,
            'اسم المورد': item.customer || 'N/A',
            'تاريخ الإضافة': item.createdAt ? item.createdAt.toISOString().slice(0, 10) : ''
        }));

        const buffer = exportExcel(data, 'المخزون');
        
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=inventory.xlsx');
        res.send(buffer);
    } catch (error) {
        console.error('Export Excel Error:', error);
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.exportLowStockToExcel = async (req, res) => {
    try {
        const { category, minDeficit, maxDeficit } = req.query;

        const match = { customerId: req.customerId, archived: { $ne: true } };
        if (category) {
            const raw = String(category).trim();
            const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
            if (parts.length > 1) match.category = { $in: parts };
            else match.category = raw;
        }

        const minDef = minDeficit !== undefined && minDeficit !== '' ? Number(minDeficit) : undefined;
        const maxDef = maxDeficit !== undefined && maxDeficit !== '' ? Number(maxDeficit) : undefined;

        const pipeline = [
            { $match: match },
            {
                $addFields: {
                    minQuantityResolved: { $ifNull: ['$minQuantity', 5] },
                }
            },
            {
                $addFields: {
                    deficit: { $subtract: ['$minQuantityResolved', '$quantity'] },
                    isLowStock: { $lt: ['$quantity', '$minQuantityResolved'] }
                }
            },
            { $match: { isLowStock: true } }
        ];

        if (Number.isFinite(minDef) || Number.isFinite(maxDef)) {
            const deficitFilter = {};
            if (Number.isFinite(minDef)) deficitFilter.$gte = minDef;
            if (Number.isFinite(maxDef)) deficitFilter.$lte = maxDef;
            pipeline.push({ $match: { deficit: deficitFilter } });
        }

        pipeline.push({ $sort: { deficit: -1, quantity: 1, createdAt: -1 } });
        pipeline.push({ $project: { minQuantityResolved: 0, isLowStock: 0 } });

        const items = await Item.aggregate(pipeline);
        if (!items || items.length === 0) {
            return res.status(404).json({ status: false, message: 'لا توجد نواقص لتصديرها', data: null });
        }

        const data = items.map(item => ({
            'اسم الصنف': item.name || 'N/A',
            'رقم الموديل': item.modelNumber || 'N/A',
            'الفئة': item.category || '',
            'الكمية الحالية': item.quantity || 0,
            'الحد الأدنى': item.minQuantity ?? 5,
            'الكمية الناقصة': Math.max(0, Number(item.minQuantity ?? 5) - Number(item.quantity || 0)),
            'السعر': item.price || 0,
            'اسم المورد': item.customer || 'N/A',
        }));

        const buffer = exportExcel(data, 'نواقص المخزون');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=low-stock.xlsx');
        res.send(buffer);
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// مصروفات
exports.updateExpense = async (req, res) => {
    try {
        const { description, amount } = req.body;
        const expense = await Expense.findOneAndUpdate(
            { _id: req.params.id, customerId: req.customerId },
            { description, amount },
            { new: true }
        );
        if (!expense) return res.status(404).json({ status: false, message: 'المصروف غير موجود', data: null });
        res.status(200).json({ status: true, message: 'تم تحديث المصروف', data: expense });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.deleteExpense = async (req, res) => {
    try {
        const expense = await Expense.findOneAndDelete({ _id: req.params.id, customerId: req.customerId });
        if (!expense) return res.status(404).json({ status: false, message: 'المصروف غير موجود', data: null });

        // حذف المصروف بيلغي حركة الخزينة المرتبطة بيه، نفس سلوك المسار الأساسي /api/expenses/:id
        await voidEntriesByReferenceSafe({
            customerId: req.customerId,
            referenceType: 'expense',
            referenceId: expense._id,
            voidedBy: req.user?._id || null,
            reason: 'حذف المصروف',
        });

        res.status(200).json({ status: true, message: 'تم حذف المصروف', data: null });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.getItemMovements = async (req, res) => {
    try {
        const { id } = req.params;
        const { page = 1, limit = 20, from, to } = req.query;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
        }

        const item = await Item.findOne({ _id: id, customerId: req.customerId }).lean();
        if (!item) {
            return res.status(404).json({ status: false, message: 'المنتج غير موجود', data: null });
        }

        const filter = { itemId: id, customerId: req.customerId };
        if (from || to) {
            filter.date = {};
            if (from) filter.date.$gte = new Date(from);
            if (to) {
                const endDate = new Date(to);
                endDate.setHours(23, 59, 59, 999);
                filter.date.$lte = endDate;
            }
        }

        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));

        const [movements, total] = await Promise.all([
            mongoose.model('StockMovement').find(filter)
                .sort({ date: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            mongoose.model('StockMovement').countDocuments(filter)
        ]);

        return res.status(200).json({
            status: true,
            message: 'حركات الصنف المالي والكمي',
            data: {
                item,
                movements,
                pagination: {
                    total,
                    page: pageNum,
                    limit: limitNum,
                    totalPages: Math.ceil(total / limitNum)
                }
            }
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};
