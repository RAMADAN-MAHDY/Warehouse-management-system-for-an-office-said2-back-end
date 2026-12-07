const mongoose = require('mongoose');
const Item = require('../models/Item');
const SaleInvoice = require('../models/SaleInvoice');
const Return = require('../models/Return');
const Expense = require('../models/Expense');
const StockMovement = require('../models/StockMovement');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const Client = require('../models/Client');
const Supplier = require('../models/Supplier');
const { round2 } = require('../utils/money');

const parsePositiveInt = (value, defaultValue, maxValue) => {
    const parsed = parseInt(value, 10);
    if (Number.isNaN(parsed)) return defaultValue;
    return Math.min(maxValue, Math.max(1, parsed));
};

/**
 * ملخص شامل للعميل الحالي
 * GET /api/reports/summary
 */
exports.getSummary = async (req, res) => {
    try {
        const cid = req.customerId;

        const [
            totalItemsCount,
            totalPurchaseInvoicesAgg,
            saleAgg,
            returnAgg,
            expensesList,
            recentSales,
            lowStockItems,
            topDebtorClient
        ] = await Promise.all([
            Item.countDocuments({ customerId: cid }),
            PurchaseInvoice.aggregate([
                { $match: { customerId: cid, status: 'posted' } },
                { $group: { _id: null, total: { $sum: "$grandTotal" }, count: { $sum: 1 } } }
            ]),
            // كل استعلامات فواتير البيع في استعلام واحد بـ$facet (بدل 3 مرات على نفس المجموعة)
            SaleInvoice.aggregate([
                { $match: { customerId: cid } },
                {
                    $facet: {
                        totals: [
                            {
                                $group: {
                                    _id: null,
                                    total: { $sum: '$total' },
                                    // الفاتورة المتعددة الأصناف بتتحسب فاتورة واحدة (بـ invoiceGroupId)
                                    invoices: { $addToSet: { $ifNull: ['$invoiceGroupId', { $toString: '$_id' }] } }
                                }
                            },
                            { $project: { total: 1, count: { $size: '$invoices' } } }
                        ],
                        cogs: [
                            { $group: { _id: null, total: { $sum: { $ifNull: ["$totalCost", { $multiply: ["$quantity", "$costPrice"] }] } } } }
                        ],
                        payment: [
                            {
                                $group: {
                                    _id: { $ifNull: ['$invoiceGroupId', { $toString: '$_id' }] },
                                    total: { $sum: '$total' },
                                    paid: { $sum: { $ifNull: ['$paidAmount', 0] } },
                                    returned: { $sum: { $ifNull: ['$returnedAmount', 0] } }
                                }
                            },
                            {
                                $group: {
                                    _id: null,
                                    unpaid: { $sum: { $cond: [{ $lte: ['$paid', 0] }, 1, 0] } },
                                    partial: {
                                        $sum: {
                                            $cond: [
                                                {
                                                    $and: [
                                                        { $gt: ['$paid', 0] },
                                                        { $lt: [{ $add: ['$paid', 0.005] }, { $subtract: ['$total', '$returned'] }] }
                                                    ]
                                                },
                                                1,
                                                0
                                            ]
                                        }
                                    }
                                }
                            }
                        ]
                    }
                }
            ]),
            // كل استعلامات المرتجعات في استعلام واحد بـ$facet
            Return.aggregate([
                { $match: { customerId: cid } },
                {
                    $facet: {
                        totals: [
                            { $group: { _id: null, total: { $sum: "$total" }, count: { $sum: 1 } } }
                        ],
                        cogs: [
                            { $group: { _id: null, total: { $sum: { $ifNull: ["$totalCost", { $multiply: ["$quantity", "$costPrice"] }] } } } }
                        ]
                    }
                }
            ]),
            Expense.find({ customerId: cid }).select('amount').lean(),
            SaleInvoice.find({ customerId: cid }).sort({ createdAt: -1 }).limit(5).lean(),
            Item.find({
                customerId: cid,
                archived: { $ne: true },
                $expr: { $lt: ['$quantity', { $ifNull: ['$minQuantity', 5] }] }
            }).limit(10).lean(),
            Client.findOne({ customerId: cid, balance: { $gt: 0 } }).sort({ balance: -1 }).lean()
        ]);

        const totalExpenses = round2(expensesList.reduce((sum, e) => sum + e.amount, 0));
        const grossSales = round2(saleAgg[0]?.totals[0]?.total || 0);
        const grossCOGS = round2(saleAgg[0]?.cogs[0]?.total || 0);
        const totalReturns = round2(returnAgg[0]?.totals[0]?.total || 0);
        const returnsCOGS = round2(returnAgg[0]?.cogs[0]?.total || 0);
        const totalSales = round2(grossSales - totalReturns);
        const totalCOGS = round2(grossCOGS - returnsCOGS);
        const totalPurchaseInvoices = round2(totalPurchaseInvoicesAgg[0]?.total || 0);
        const netProfit = round2(totalSales - totalCOGS - totalExpenses);
        const unpaidInvoices = saleAgg[0]?.payment[0]?.unpaid || 0;
        const partiallyPaidInvoices = saleAgg[0]?.payment[0]?.partial || 0;

        res.json({
            status: true,
            data: {
                customerId: cid,
                companyName: req.user?.companyName || '',
                inventory: {
                    totalItems: totalItemsCount,
                    lowStockItems
                },
                financials: {
                    totalSales,
                    grossSales,
                    totalReturns,
                    salesCount: saleAgg[0]?.totals[0]?.count || 0,
                    totalCOGS,
                    grossCOGS,
                    returnsCOGS,
                    totalPurchases: totalPurchaseInvoices,
                    purchasesCount: totalPurchaseInvoicesAgg[0]?.count || 0,
                    totalExpenses,
                    netProfit,
                    unpaidInvoicesCount: unpaidInvoices,
                    partiallyPaidCount: partiallyPaidInvoices
                },
                topDebtorClient: topDebtorClient ? {
                    _id: topDebtorClient._id,
                    name: topDebtorClient.name,
                    code: topDebtorClient.code,
                    phone: topDebtorClient.phone,
                    balance: topDebtorClient.balance
                } : null,
                recentSales
            }
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

/**
 * ملخص خفيف ومخصص لاستهلاك الـ AI
 * GET /api/reports/ai-overview
 */
exports.getAiOverview = async (req, res) => {
    try {
        const cid = req.customerId;
        const topClientsLimit = parsePositiveInt(req.query.topClientsLimit, 10, 50);
        const topSuppliersLimit = parsePositiveInt(req.query.topSuppliersLimit, 10, 50);
        const recentSalesLimit = parsePositiveInt(req.query.recentSalesLimit, 20, 50);
        const recentPurchaseInvoicesLimit = parsePositiveInt(req.query.recentPurchaseInvoicesLimit, 20, 50);

        const [activeClientsCount, suppliersCount, salesAgg, purchaseAgg, topClientDebts, topSupplierDebts, recentSales, recentPurchaseInvoices] = await Promise.all([
            Client.countDocuments({ customerId: cid, isActive: true }),
            Supplier.countDocuments({ customerId: cid }),
            SaleInvoice.aggregate([
                { $match: { customerId: cid } },
                {
                    $project: {
                        total: 1,
                        paymentStatus: 1,
                        remainingAmount: { $subtract: ['$total', { $ifNull: ['$paidAmount', 0] }] }
                    }
                },
                {
                    $group: {
                        _id: null,
                        totalSales: { $sum: '$total' },
                        salesInvoicesCount: { $sum: 1 },
                        openSalesInvoicesCount: {
                            $sum: {
                                $cond: [{ $in: ['$paymentStatus', ['unpaid', 'partial']] }, 1, 0]
                            }
                        },
                        openSalesInvoicesAmount: {
                            $sum: {
                                $cond: [{ $in: ['$paymentStatus', ['unpaid', 'partial']] }, '$remainingAmount', 0]
                            }
                        }
                    }
                }
            ]),
            PurchaseInvoice.aggregate([
                { $match: { customerId: cid, status: 'posted' } },
                {
                    $project: {
                        grandTotal: 1,
                        paymentStatus: 1,
                        remainingAmount: { $subtract: ['$grandTotal', { $ifNull: ['$paidAmount', 0] }] }
                    }
                },
                {
                    $group: {
                        _id: null,
                        totalPurchases: { $sum: '$grandTotal' },
                        purchaseInvoicesCount: { $sum: 1 },
                        openPurchaseInvoicesCount: {
                            $sum: {
                                $cond: [{ $in: ['$paymentStatus', ['unpaid', 'partial']] }, 1, 0]
                            }
                        },
                        openPurchaseInvoicesAmount: {
                            $sum: {
                                $cond: [{ $in: ['$paymentStatus', ['unpaid', 'partial']] }, '$remainingAmount', 0]
                            }
                        }
                    }
                }
            ]),
            Client.find({
                customerId: cid,
                isActive: true,
                balance: { $gt: 0 }
            })
                .sort({ balance: -1 })
                .limit(topClientsLimit)
                .select('name code balance phone')
                .lean(),
            Supplier.find({
                customerId: cid,
                balance: { $gt: 0 }
            })
                .sort({ balance: -1 })
                .limit(topSuppliersLimit)
                .select('name balance phone')
                .lean(),
            SaleInvoice.find({ customerId: cid })
                .sort({ createdAt: -1 })
                .limit(recentSalesLimit)
                .select('_id invoiceGroupId clientName clientId total paidAmount paymentStatus createdAt')
                .populate('clientId', 'name code')
                .lean(),
            PurchaseInvoice.find({ customerId: cid, status: 'posted' })
                .sort({ date: -1, createdAt: -1 })
                .limit(recentPurchaseInvoicesLimit)
                .select('_id invoiceNumber supplierId grandTotal paidAmount paymentStatus date createdAt')
                .populate('supplierId', 'name')
                .lean()
        ]);

        const salesSummary = salesAgg[0] || {
            totalSales: 0,
            salesInvoicesCount: 0,
            openSalesInvoicesCount: 0,
            openSalesInvoicesAmount: 0
        };
        const purchaseSummary = purchaseAgg[0] || {
            totalPurchases: 0,
            purchaseInvoicesCount: 0,
            openPurchaseInvoicesCount: 0,
            openPurchaseInvoicesAmount: 0
        };

        res.json({
            status: true,
            data: {
                customerId: cid,
                companyName: req.user?.companyName || '',
                generatedAt: new Date().toISOString(),
                counts: {
                    activeClients: activeClientsCount,
                    suppliers: suppliersCount,
                    salesInvoices: salesSummary.salesInvoicesCount,
                    purchaseInvoices: purchaseSummary.purchaseInvoicesCount
                },
                financials: {
                    totalSales: salesSummary.totalSales,
                    totalPurchases: purchaseSummary.totalPurchases,
                    openSalesInvoicesCount: salesSummary.openSalesInvoicesCount,
                    openSalesInvoicesAmount: salesSummary.openSalesInvoicesAmount,
                    openPurchaseInvoicesCount: purchaseSummary.openPurchaseInvoicesCount,
                    openPurchaseInvoicesAmount: purchaseSummary.openPurchaseInvoicesAmount
                },
                topClientDebts: topClientDebts.map((client) => ({
                    id: client._id,
                    name: client.name,
                    code: client.code,
                    phone: client.phone || null,
                    balance: client.balance
                })),
                topSupplierDebts: topSupplierDebts.map((supplier) => ({
                    id: supplier._id,
                    name: supplier.name,
                    phone: supplier.phone || null,
                    balance: supplier.balance
                })),
                recentSalesInvoices: recentSales.map((invoice) => ({
                    id: invoice._id,
                    invoiceNumber: invoice.invoiceGroupId || invoice._id,
                    clientName: invoice.clientName || invoice.clientId?.name || 'عميل غير محدد',
                    clientCode: invoice.clientId?.code || null,
                    total: invoice.total,
                    paidAmount: invoice.paidAmount || 0,
                    remainingAmount: Math.max((invoice.total || 0) - (invoice.paidAmount || 0), 0),
                    paymentStatus: invoice.paymentStatus,
                    date: invoice.createdAt
                })),
                recentPurchaseInvoices: recentPurchaseInvoices.map((invoice) => ({
                    id: invoice._id,
                    invoiceNumber: invoice.invoiceNumber,
                    supplierName: invoice.supplierId?.name || 'مورد غير محدد',
                    total: invoice.grandTotal,
                    paidAmount: invoice.paidAmount || 0,
                    remainingAmount: Math.max((invoice.grandTotal || 0) - (invoice.paidAmount || 0), 0),
                    paymentStatus: invoice.paymentStatus,
                    date: invoice.date || invoice.createdAt
                })),
                limits: {
                    topClients: topClientsLimit,
                    topSuppliers: topSuppliersLimit,
                    recentSales: recentSalesLimit,
                    recentPurchaseInvoices: recentPurchaseInvoicesLimit
                }
            }
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

/**
 * ملخص يومي للمبيعات والأرباح (للرسم البياني الزمني في الداشبورد)
 * GET /api/reports/daily?days=7
 */
exports.getDailySummary = async (req, res) => {
    try {
        const cid = req.customerId;
        const days = Math.min(90, Math.max(1, parseInt(req.query.days) || 7));

        // نستخدم نفس أساس التجميع (UTC) عشان مفاتيح الأيام تطابق اللي Mongo بيرجعه
        const startDate = new Date();
        startDate.setUTCHours(0, 0, 0, 0);
        startDate.setUTCDate(startDate.getUTCDate() - days + 1);

        const [salesByDay, returnsByDay, expensesByDay] = await Promise.all([
            SaleInvoice.aggregate([
                { $match: { customerId: cid, createdAt: { $gte: startDate } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                        sales: { $sum: '$total' },
                        cogs: { $sum: { $ifNull: ['$totalCost', { $multiply: ['$quantity', '$costPrice'] }] } },
                        // الفاتورة المتعددة الأصناف = فاتورة واحدة
                        invoiceIds: { $addToSet: { $ifNull: ['$invoiceGroupId', { $toString: '$_id' }] } }
                    }
                },
                { $project: { sales: 1, cogs: 1, count: { $size: '$invoiceIds' } } },
                { $sort: { _id: 1 } }
            ]),
            Return.aggregate([
                { $match: { customerId: cid, date: { $gte: startDate } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$date' } },
                        returns: { $sum: '$total' },
                        returnsCost: { $sum: { $multiply: ['$quantity', { $ifNull: ['$costPrice', 0] }] } }
                    }
                }
            ]),
            Expense.aggregate([
                { $match: { customerId: cid, date: { $gte: startDate } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$date' } },
                        expenses: { $sum: '$amount' }
                    }
                }
            ])
        ]);

        // بناء map للمرتجعات لسهولة البحث
        const returnsMap = {};
        const returnsCostMap = {};
        returnsByDay.forEach(r => {
            returnsMap[r._id] = r.returns;
            returnsCostMap[r._id] = r.returnsCost || 0;
        });
        const expensesMap = {};
        expensesByDay.forEach(e => { expensesMap[e._id] = e.expenses; });

        // بناء مصفوفة الأيام كاملة (بما فيها الأيام التي لا يوجد فيها مبيعات = صفر)
        const result = [];
        for (let i = 0; i < days; i++) {
            const d = new Date(startDate);
            d.setUTCDate(startDate.getUTCDate() + i);
            const dateStr = d.toISOString().slice(0, 10);
            const dayData = salesByDay.find(s => s._id === dateStr);
            const dayReturns = returnsMap[dateStr] || 0;
            const dayExpenses = expensesMap[dateStr] || 0;
            const netSales = (dayData?.sales || 0) - dayReturns;
            // تكلفة المرتجعات تُخصم أيضاً حتى يطابق صافي الربح صفحة الأرباح
            const netCogs = (dayData?.cogs || 0) - (returnsCostMap[dateStr] || 0);
            result.push({
                date: dateStr,
                sales: round2(netSales),
                cogs: round2(netCogs),
                returns: round2(dayReturns),
                expenses: round2(dayExpenses),
                profit: round2(netSales - netCogs - dayExpenses),
                count: dayData?.count || 0
            });
        }

        res.json({ status: true, data: result });
    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: error.message });
    }
};

/**
 * تقرير حركة المخزون مع فلاتر وتصفح صفحات
 * GET /api/reports/stock-movements?itemId=&direction=&reason=&from=&to=&page=1&limit=50
 */
exports.getStockMovements = async (req, res) => {
    try {
        const cid = req.customerId;
        const { itemId, direction, reason, from, to, page = 1, limit = 50 } = req.query;
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(200, Math.max(1, parseInt(limit)));

        const filter = { customerId: cid };
        if (itemId) {
            if (!mongoose.Types.ObjectId.isValid(itemId)) {
                return res.status(400).json({ status: false, message: 'الصنف المختار غير صالح', data: null });
            }
            filter.itemId = itemId;
        }
        if (direction) {
            filter.direction = direction;
        }
        if (reason) {
            filter.reason = reason;
        }
        if (from || to) {
            filter.date = {};
            if (from) filter.date.$gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                filter.date.$lt = toDate;
            }
        }

        const [movements, total] = await Promise.all([
            StockMovement.find(filter)
                .populate('itemId')
                .sort({ date: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            StockMovement.countDocuments(filter)
        ]);

        res.json({
            status: true,
            data: {
                customerId: cid,
                pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
                movements
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.getProfitSummaryJson = async (req, res) => {
    try {
        const cid = req.customerId;
        const totalPurchaseInvoicesAgg = await PurchaseInvoice.aggregate([
            { $match: { customerId: cid, status: 'posted' } },
            { $group: { _id: null, total: { $sum: "$grandTotal" } } }
        ]);
        const salesAgg = await SaleInvoice.aggregate([
            { $match: { customerId: cid } },
            { $group: { _id: null, total: { $sum: "$total" } } }
        ]);

        const cogsAgg = await SaleInvoice.aggregate([
            { $match: { customerId: cid } },
                { $group: { _id: null, total: { $sum: { $ifNull: ["$totalCost", { $multiply: ["$quantity", "$costPrice"] }] } } } }
        ]);

        const returnsAgg = await Return.aggregate([
            { $match: { customerId: cid } },
            { $group: { _id: null, total: { $sum: "$total" } } }
        ]);

        const returnsCOGSAgg = await Return.aggregate([
            { $match: { customerId: cid } },
                { $group: { _id: null, total: { $sum: { $ifNull: ["$totalCost", { $multiply: ["$quantity", "$costPrice"] }] } } } }
        ]);

        const expenses = await Expense.find({ customerId: cid }).sort({ date: -1 }).lean();
        const totalExpenses = expenses.reduce((sum, expense) => sum + expense.amount, 0);

        const grossSales = salesAgg[0]?.total || 0;
        const grossCOGS = cogsAgg[0]?.total || 0;
        const totalReturns = returnsAgg[0]?.total || 0;
        const returnsCOGS = returnsCOGSAgg[0]?.total || 0;
        const totalSales = grossSales - totalReturns;
        const totalCOGS = grossCOGS - returnsCOGS;
        const netProfit = totalSales - totalCOGS - totalExpenses;

        res.json({
            status: true,
            data: {
                totalPurchases: totalPurchaseInvoicesAgg[0]?.total || 0,
                totalSales,
                grossSales,
                totalReturns,
                totalCOGS,
                grossCOGS,
                returnsCOGS,
                netProfit,
                totalExpenses,
                // purchases,
                // expenses
            }
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ status: false, message: 'خطأ في جلب البيانات' });
    }
};

/**
 * تقرير المبيعات مع فلاتر تاريخية
 * GET /api/reports/sales?from=2024-01-01&to=2024-12-31&page=1&limit=50
 */
exports.getSalesReport = async (req, res) => {
    try {
        const cid = req.customerId;
        const { from, to, page = 1, limit = 50, groupBy } = req.query;
        const pageNum = Math.max(1, parseInt(page));
        const limitNum = Math.min(200, Math.max(1, parseInt(limit)));

        const filter = { customerId: cid };
        if (from || to) {
            filter.createdAt = {};
            if (from) filter.createdAt.$gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                filter.createdAt.$lt = toDate;
            }
        }

        const returnFilter = { customerId: cid };
        if (from || to) {
            returnFilter.date = {};
            if (from) returnFilter.date.$gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                returnFilter.date.$lt = toDate;
            }
        }

        const [invoices, total, salesAgg, returnsAgg] = await Promise.all([
            SaleInvoice.find(filter)
                .sort({ createdAt: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean(),
            SaleInvoice.countDocuments(filter),
            SaleInvoice.aggregate([
                { $match: filter },
                { $group: { _id: null, totalRevenue: { $sum: "$total" }, totalQty: { $sum: "$quantity" }, avgPrice: { $avg: "$price" } } }
            ]),
            Return.aggregate([
                { $match: returnFilter },
                { $group: { _id: null, totalReturns: { $sum: "$total" }, totalReturnedQty: { $sum: "$quantity" } } }
            ])
        ]);

        const grossRevenue = salesAgg[0]?.totalRevenue || 0;
        const grossQuantitySold = salesAgg[0]?.totalQty || 0;
        const totalReturns = returnsAgg[0]?.totalReturns || 0;
        const totalReturnedQuantity = returnsAgg[0]?.totalReturnedQty || 0;
        const netRevenue = grossRevenue - totalReturns;
        const netQuantitySold = grossQuantitySold - totalReturnedQuantity;

        res.json({
            status: true,
            data: {
                customerId: cid,
                pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
                summary: {
                    totalRevenue: netRevenue,
                    grossRevenue,
                    totalReturns,
                    totalQuantitySold: netQuantitySold,
                    grossQuantitySold,
                    totalReturnedQuantity,
                    averagePrice: salesAgg[0]?.avgPrice || 0
                },
                invoices
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

/**
 * تقرير المخزون الحالي
 * GET /api/reports/inventory?search=&lowStock=true
 */
exports.getInventoryReport = async (req, res) => {
    try {
        const cid = req.customerId;
        const { search, lowStock } = req.query;

        const filter = { customerId: cid };
        if (search) {
            filter.$or = [
                { modelNumber: { $regex: search, $options: 'i' } },
                { name: { $regex: search, $options: 'i' } }
            ];
        }
        if (lowStock === 'true') {
            filter.$expr = { $lt: ['$quantity', { $ifNull: ['$minQuantity', 5] }] };
        }

        const [items, aggregate] = await Promise.all([
            Item.find(filter).sort({ quantity: 1 }).lean(),
            Item.aggregate([
                { $match: { customerId: cid } },
                {
                    $group: {
                        _id: null,
                        totalItems: { $sum: 1 },
                        totalValue: { $sum: { $multiply: ["$price", "$quantity"] } },
                        totalQuantity: { $sum: "$quantity" },
                        outOfStock: { $sum: { $cond: [{ $eq: ["$quantity", 0] }, 1, 0] } },
                        lowStock: { $sum: { $cond: [{ $lt: ["$quantity", { $ifNull: ["$minQuantity", 5] }] }, 1, 0] } }
                    }
                }
            ])
        ]);

        res.json({
            status: true,
            data: {
                customerId: cid,
                summary: aggregate[0] || { totalItems: 0, totalValue: 0, totalQuantity: 0, outOfStock: 0, lowStock: 0 },
                items
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

/**
 * تقرير الأرباح مع فلتر تاريخي
 * GET /api/reports/profit?from=2024-01-01&to=2024-12-31
 */
exports.getProfitReport = async (req, res) => {
    try {
        const cid = req.customerId;
        const { from, to } = req.query;

        const salesFilter = { customerId: cid };
        if (from || to) {
            salesFilter.createdAt = {};
            if (from) salesFilter.createdAt.$gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                salesFilter.createdAt.$lt = toDate;
            }
        }

        const returnFilter = { customerId: cid };
        if (from || to) {
            returnFilter.date = {};
            if (from) returnFilter.date.$gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                returnFilter.date.$lt = toDate;
            }
        }

        const expenseFilter = { customerId: cid };
        if (from || to) {
            expenseFilter.date = {};
            if (from) expenseFilter.date.$gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                expenseFilter.date.$lt = toDate;
            }
        }

        const purchaseInvoiceFilter = { customerId: cid, status: 'posted' };
        if (from || to) {
            purchaseInvoiceFilter.date = {};
            if (from) purchaseInvoiceFilter.date.$gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                purchaseInvoiceFilter.date.$lt = toDate;
            }
        }

        const [purchaseInvoicesAgg, salesAgg, cogsAgg, returnsAgg, returnsCOGSAgg, expensesAgg] = await Promise.all([
            PurchaseInvoice.aggregate([
                { $match: purchaseInvoiceFilter },
                { $group: { _id: null, total: { $sum: "$grandTotal" } } }
            ]),
            SaleInvoice.aggregate([
                { $match: salesFilter },
                { $group: { _id: null, total: { $sum: "$total" } } }
            ]),
            SaleInvoice.aggregate([
                { $match: salesFilter },
                    { $group: { _id: null, total: { $sum: { $ifNull: ["$totalCost", { $multiply: ["$quantity", "$costPrice"] }] } } } }
            ]),
            Return.aggregate([
                { $match: returnFilter },
                { $group: { _id: null, total: { $sum: "$total" } } }
            ]),
            Return.aggregate([
                { $match: returnFilter },
                    { $group: { _id: null, total: { $sum: { $ifNull: ["$totalCost", { $multiply: ["$quantity", "$costPrice"] }] } } } }
            ]),
            Expense.aggregate([
                { $match: expenseFilter },
                { $group: { _id: null, total: { $sum: "$amount" } } }
            ])
        ]);

        const totalPurchases = purchaseInvoicesAgg[0]?.total || 0;
        const grossSales = salesAgg[0]?.total || 0;
        const totalReturns = returnsAgg[0]?.total || 0;
        const totalSales = grossSales - totalReturns;
        const totalExpenses = expensesAgg[0]?.total || 0;
        const grossCOGS = cogsAgg[0]?.total || 0;
        const returnsCOGS = returnsCOGSAgg[0]?.total || 0;
        const totalCOGS = grossCOGS - returnsCOGS;
        const grossProfit = totalSales - totalCOGS;
        const netProfit = grossProfit - totalExpenses;
        const profitMargin = totalSales > 0 ? ((netProfit / totalSales) * 100).toFixed(2) : 0;

        res.json({
            status: true,
            data: {
                customerId: cid,
                period: { from: from || 'All time', to: to || 'Now' },
                totalSales,
                grossSales,
                totalReturns,
                totalPurchases,
                totalCOGS,
                grossCOGS,
                returnsCOGS,
                totalExpenses,
                grossProfit,
                netProfit,
                profitMarginPercent: parseFloat(profitMargin)
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};
