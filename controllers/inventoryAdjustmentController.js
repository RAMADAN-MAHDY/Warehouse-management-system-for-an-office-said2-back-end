const mongoose = require('mongoose');
const InventoryAdjustment = require('../models/InventoryAdjustment');
const Item = require('../models/Item');
const StockMovement = require('../models/StockMovement');
const { checkAndNotifyLowStock } = require('./notificationController');
const { withTransactionRetry } = require('../utils/retryTransaction');

const recalcWeightedAverageOnIn = ({ oldQty, oldAvgCost, inQty, inUnitCost }) => {
    const oldTotal = oldQty * oldAvgCost;
    const inTotal = inQty * inUnitCost;
    const newQty = oldQty + inQty;
    const newAvg = newQty > 0 ? (oldTotal + inTotal) / newQty : 0;
    return { newQty, newAvgCost: newAvg };
};


/**
 * تطبيق تسوية على صنف: تحديث الكمية (ومتوسط التكلفة لو فيه unitCost) + سجل التسوية + حركة المخزون.
 * بتتشارك مع أي مكان محتاج يسجّل تسوية (زي الرصيد الافتتاحي عند إضافة صنف)، عشان المنطق يفضل في مكان واحد.
 * لو اتبعتت session كل الكتابة بتتم جواها (معاملة واحدة). بترمي خطأ بـ status=409 لو المخزون هيبقى سالب.
 */
exports.applyAdjustmentToItem = async ({ item, delta, unitCost, reason, date, userId }, session) => {
    const opts = session ? { session } : {};
    const qty = Number(delta);
    const absQty = Math.abs(qty);
    const newStock = Number(item.quantity) + qty;
    if (newStock < 0) {
        const err = new Error('لا يمكن أن يصبح المخزون سالباً');
        err.status = 409;
        throw err;
    }

    if (qty > 0 && unitCost !== undefined) {
        const { newQty, newAvgCost } = recalcWeightedAverageOnIn({
            oldQty: Number(item.quantity),
            oldAvgCost: Number(item.costPrice),
            inQty: absQty,
            inUnitCost: Number(unitCost),
        });
        item.quantity = newQty;
        item.costPrice = newAvgCost;
    } else {
        item.quantity = newStock;
    }
    await item.save(opts);

    const adjDate = date ? new Date(date) : new Date();
    const [created] = await InventoryAdjustment.create(
        [{
            customerId: item.customerId,
            itemId: item._id,
            qtyDelta: qty,
            unitCost: unitCost !== undefined ? Number(unitCost) : undefined,
            reason: reason || '',
            date: adjDate,
            createdBy: userId,
        }],
        opts
    );

    await StockMovement.create(
        [{
            customerId: item.customerId,
            itemId: item._id,
            qty: absQty,
            direction: qty > 0 ? 'IN' : 'OUT',
            reason: 'ADJUSTMENT',
            referenceType: 'INVENTORY_ADJUSTMENT',
            referenceId: created._id,
            unitCost: unitCost !== undefined ? Number(unitCost) : undefined,
            date: created.date,
        }],
        opts
    );
    return created;
};

exports.createInventoryAdjustment = async (req, res) => {
    const session = await mongoose.startSession();
    const runWithTransaction = async () => {
        session.startTransaction();
        const { itemId, qtyDelta, unitCost, reason, date } = req.body;

        if (!mongoose.Types.ObjectId.isValid(itemId)) {
            return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
        }

        const item = await Item.findOne({ _id: itemId, customerId: req.customerId }).session(session);
        if (!item) return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });
        if (item.archived) {
            await session.abortTransaction();
            return res.status(400).json({ status: false, message: `الصنف (${item.name} - ${item.modelNumber}) مؤرشف، مش ممكن تعمل عليه تسوية جديدة.`, data: null });
        }

        const delta = Number(qtyDelta);
        const movementDirection = delta > 0 ? 'IN' : 'OUT';
        const absQty = Math.abs(delta);

        const newStock = Number(item.quantity) + delta;
        if (newStock < 0) {
            await session.abortTransaction();
            return res.status(409).json({ status: false, message: 'لا يمكن أن يصبح المخزون سالباً', data: null });
        }

        if (delta > 0 && unitCost !== undefined) {
            const { newQty, newAvgCost } = recalcWeightedAverageOnIn({
                oldQty: Number(item.quantity),
                oldAvgCost: Number(item.costPrice),
                inQty: absQty,
                inUnitCost: Number(unitCost),
            });
            item.quantity = newQty;
            item.costPrice = newAvgCost;
        } else {
            item.quantity = newStock;
        }

        await item.save({ session });
        checkAndNotifyLowStock(item, req.customerId);


        const doc = await InventoryAdjustment.create(
            [
                {
                    customerId: req.customerId,
                    itemId: item._id,
                    qtyDelta: delta,
                    unitCost: unitCost !== undefined ? Number(unitCost) : undefined,
                    reason: reason || '',
                    date: date ? new Date(date) : new Date(),
                    createdBy: req.user?._id,
                }
            ],
            { session }
        );

        const created = doc[0];

        await StockMovement.create(
            [
                {
                    customerId: req.customerId,
                    itemId: item._id,
                    qty: absQty,
                    direction: movementDirection,
                    reason: 'ADJUSTMENT',
                    referenceType: 'INVENTORY_ADJUSTMENT',
                    referenceId: created._id,
                    unitCost: unitCost !== undefined ? Number(unitCost) : undefined,
                    date: created.date,
                }
            ],
            { session }
        );

        await session.commitTransaction();
        return res.status(201).json({ status: true, message: 'تم تعديل المخزون', data: created });
    };

    try {
        return await runWithTransaction();
    } catch (error) {
        const msg = String(error?.message || '');
        if (msg.includes('Transaction numbers are only allowed') || msg.includes('replica set')) {
            try {
                session.endSession();
            } catch (_) {}
            return await exports.createInventoryAdjustmentNoTx(req, res);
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

exports.createInventoryAdjustmentNoTx = async (req, res) => {
    try {
        const { itemId, qtyDelta, unitCost, reason, date } = req.body;

        if (!mongoose.Types.ObjectId.isValid(itemId)) {
            return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
        }

        const item = await Item.findOne({ _id: itemId, customerId: req.customerId });
        if (!item) return res.status(404).json({ status: false, message: 'الصنف غير موجود', data: null });
        if (item.archived) {
            return res.status(400).json({ status: false, message: `الصنف (${item.name} - ${item.modelNumber}) مؤرشف، مش ممكن تعمل عليه تسوية جديدة.`, data: null });
        }

        const delta = Number(qtyDelta);
        const movementDirection = delta > 0 ? 'IN' : 'OUT';
        const absQty = Math.abs(delta);
        const newStock = Number(item.quantity) + delta;
        if (newStock < 0) {
            return res.status(409).json({ status: false, message: 'لا يمكن أن يصبح المخزون سالباً', data: null });
        }

        if (delta > 0 && unitCost !== undefined) {
            const { newQty, newAvgCost } = recalcWeightedAverageOnIn({
                oldQty: Number(item.quantity),
                oldAvgCost: Number(item.costPrice),
                inQty: absQty,
                inUnitCost: Number(unitCost),
            });
            item.quantity = newQty;
            item.costPrice = newAvgCost;
        } else {
            item.quantity = newStock;
        }
        await item.save();
        checkAndNotifyLowStock(item, req.customerId);

        const created = await InventoryAdjustment.create({
            customerId: req.customerId,
            itemId: item._id,
            qtyDelta: delta,
            unitCost: unitCost !== undefined ? Number(unitCost) : undefined,
            reason: reason || '',
            date: date ? new Date(date) : new Date(),
            createdBy: req.user?._id,
        });

        await StockMovement.create({
            customerId: req.customerId,
            itemId: item._id,
            qty: absQty,
            direction: movementDirection,
            reason: 'ADJUSTMENT',
            referenceType: 'INVENTORY_ADJUSTMENT',
            referenceId: created._id,
            unitCost: unitCost !== undefined ? Number(unitCost) : undefined,
            date: created.date,
        });

        return res.status(201).json({ status: true, message: 'تم تعديل المخزون', data: created });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.listInventoryAdjustments = async (req, res) => {
    try {
        const { page = 1, limit = 20, itemId } = req.query;
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(100, Math.max(1, parseInt(limit)));

        const filter = { customerId: req.customerId };
        if (itemId) {
            if (!mongoose.Types.ObjectId.isValid(itemId)) {
                return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
            }
            filter.itemId = itemId;
        }

        const [data, total] = await Promise.all([
            InventoryAdjustment.find(filter)
                .populate('itemId')
                .sort({ date: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            InventoryAdjustment.countDocuments(filter)
        ]);

        res.status(200).json({
            status: true,
            message: 'تعديلات المخزون',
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

// إعادة المحاولة تلقائيًا عند تعارض الكتابة على مسار المعاملة
exports.createInventoryAdjustment = withTransactionRetry(exports.createInventoryAdjustment);
