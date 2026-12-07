const User = require('../models/User');
const Plan = require('../models/Plan');
const Subscription = require('../models/Subscription');
const Transaction = require('../models/Transaction');
const AuditLog = require('../models/AuditLog');
const Item = require('../models/Item');
const SaleInvoice = require('../models/SaleInvoice');
const Purchase = require('../models/Purchase');
const Expense = require('../models/Expense');
const Supplier = require('../models/Supplier');
const Client = require('../models/Client');
const axios = require('axios');

const exportExcel = require('../utils/exportExcel');
const { createNotification } = require('./notificationController');

// --- تصدير البيانات ---
exports.exportUsersExcel = async (req, res) => {
    try {
        const users = await User.find({ role: { $ne: 'superadmin' } }).sort({ createdAt: -1 }).lean();
        const usersWithSubscriptions = await Promise.all(users.map(async (user) => {
            const sub = await Subscription.findOne({ customerId: user.customerId }).lean();
            return {
                'كود العميل': user.customerId,
                'اسم المستخدم': user.username,
                'اسم الشركة': user.companyName,
                'البريد الإلكتروني': user.email || 'غير متوفر',
                'الحالة': user.isBanned ? 'محظور' : 'نشط',
                'نوع الخطة': sub ? sub.planType : 'لا يوجد',
                'حالة الاشتراك': sub ? sub.status : 'غير مسجل',
                'تاريخ انتهاء الاشتراك': sub ? new Date(sub.endDate).toLocaleDateString('ar-EG') : '-',
                'تاريخ التسجيل': new Date(user.createdAt).toLocaleDateString('ar-EG')
            };
        }));

        const buffer = exportExcel(usersWithSubscriptions, 'المستخدمين');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=users-report.xlsx');
        res.send(buffer);
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.exportTransactionsExcel = async (req, res) => {
    try {
        const transactions = await Transaction.find().sort({ createdAt: -1 }).lean();
        const data = transactions.map(t => ({
            'كود العميل': t.customerId,
            'المبلغ': t.amount,
            'رقم العملية': t.referenceNumber,
            'الخطة المطلوبة': t.planRequested,
            'الحالة': t.status === 'completed' ? 'تم القبول' : t.status === 'failed' ? 'مرفوض' : 'قيد الانتظار',
            'التاريخ': new Date(t.createdAt).toLocaleDateString('ar-EG'),
            'عولج بواسطة': t.processedBy || '-',
            'ملاحظات': t.notes || '-'
        }));

        const buffer = exportExcel(data, 'المدفوعات');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=transactions-report.xlsx');
        res.send(buffer);
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// --- إحصائيات النظام العامة ---
exports.getSystemStats = async (req, res) => {
    try {
        const [
            totalUsers,
            companyIds,
            activeSubscriptions,
            totalRevenue,
            totalItems,
            pendingPaymentsCount,
            latestPendingPayments
        ] = await Promise.all([
            User.countDocuments({ role: { $ne: 'superadmin' } }),
            // عدد الشركات = عدد الـcustomerId المختلفة (الشركة ممكن يكون فيها أكتر من مستخدم)
            User.distinct('customerId', { role: { $ne: 'superadmin' } }),
            Subscription.countDocuments({ status: 'active' }),
            Transaction.aggregate([
                { $match: { status: 'completed' } },
                { $group: { _id: null, total: { $sum: '$amount' } } }
            ]),
            Item.countDocuments(),
            Transaction.countDocuments({ status: 'pending' }),
            Transaction.aggregate([
                { $match: { status: 'pending' } },
                { $sort: { createdAt: -1 } },
                { $limit: 3 },
                {
                    $lookup: {
                        from: 'users',
                        localField: 'customerId',
                        foreignField: 'customerId',
                        as: 'companyUsers'
                    }
                },
                // بنفضّل صاحب الشركة (admin) في العرض، ولو مفيش ناخد أول عضو
                {
                    $addFields: {
                        user: {
                            $ifNull: [
                                { $first: { $filter: { input: '$companyUsers', as: 'u', cond: { $eq: ['$$u.role', 'admin'] } } } },
                                { $first: '$companyUsers' }
                            ]
                        }
                    }
                },
                {
                    $project: {
                        _id: 1,
                        customerId: 1,
                        amount: 1,
                        planRequested: 1,
                        createdAt: 1,
                        'user.username': 1,
                        'user.email': 1
                    }
                }
            ])
        ]);

        res.json({
            status: true,
            data: {
                users: totalUsers,
                companies: companyIds.length,
                activeSubscriptions,
                revenue: totalRevenue[0]?.total || 0,
                items: totalItems,
                pendingPayments: pendingPaymentsCount,
                latestPendingPayments: latestPendingPayments
            }
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

const InvoiceFile = require('../models/InvoiceFile');
const mongoose = require('mongoose');

// --- إدارة المستخدمين ---

// --- إدارة المستخدمين ---
exports.getAllUsers = async (req, res) => {
    try {
        const isOwner = req.user && req.user.role === 'owner';
        // إذا كان المُنَفِّذ مالك (owner)، يتم عرض جميع الحسابات بما فيها superadmin (ما عدا نفس حساب المالك)
        // أما إذا كان superadmin عادي، يتم عرض المستخدمين بدون حسابات superadmin أو owner
        const query = isOwner 
            ? { _id: { $ne: req.user._id } }
            : { role: { $nin: ['superadmin', 'owner'] } };

        const users = await User.find(query).sort({ createdAt: -1 }).lean();
        
        // جلب تفاصيل الاشتراك لكل مستخدم
        const usersWithSubscriptions = await Promise.all(users.map(async (user) => {
            const subscription = await Subscription.findOne({ customerId: user.customerId }).lean();
            return {
                ...user,
                subscription: subscription || null
            };
        }));

        res.json({ status: true, data: usersWithSubscriptions });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.updateUserStatus = async (req, res) => {
    try {
        const { userId } = req.params;
        const { isBanned, role, reason } = req.body;

        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ status: false, message: 'المستخدم غير موجود' });

        const isRequesterOwner = req.user && req.user.role === 'owner';
        const isTargetSuperAdminOrOwner = user.role === 'superadmin' || user.role === 'owner';
        const isPromotingToSuperAdminOrOwner = role === 'superadmin' || role === 'owner';

        // فقط الـ Owner يملك صلاحية تغيير صلاحيات/بيانات سوبر أدمن أو المالك، أو الترقية إليها
        if ((isTargetSuperAdminOrOwner || isPromotingToSuperAdminOrOwner) && !isRequesterOwner) {
            return res.status(403).json({ 
                status: false, 
                message: 'تعديل صلاحيات أو بيانات المالك والسوبر أدمن متاح فقط لحساب المالك (Owner)' 
            });
        }

        const oldStatus = user.isBanned;
        const oldRole = user.role;

        // لو بننزّل دور الأدمن، لازم يفضل أدمن تاني في نفس الشركة (وإلا الشركة مش هتقدر تدير فريقها)
        if (role && user.role === 'admin' && role !== 'admin') {
            const companyUsers = await User.countDocuments({ customerId: user.customerId });
            const otherAdmins = await User.countDocuments({ customerId: user.customerId, role: 'admin', _id: { $ne: user._id } });
            if (companyUsers > 1 && otherAdmins === 0) {
                return res.status(400).json({
                    status: false,
                    message: 'الحساب ده هو الأدمن الوحيد في شركة فيها أعضاء تانيين. عيّن أدمن تاني الأول قبل ما تنزّل دوره.'
                });
            }
        }

        if (isBanned !== undefined) user.isBanned = isBanned;
        if (role) user.role = role;

        await user.save();

        // تسجيل العملية في AuditLog
        await AuditLog.create({
            action: isBanned !== oldStatus 
                ? (isBanned ? 'BAN_USER' : 'UNBAN_USER') 
                : (role && role !== oldRole ? 'UPDATE_USER_ROLE' : 'UPDATE_USER_STATUS'),
            customerId: user.customerId,
            details: { 
                reason: reason || 'تحديث بيانات/صلاحيات المستخدم من لوحة التحكم',
                performedBy: req.user.username,
                oldRole,
                newRole: user.role,
                userId: user._id
            },
            ipAddress: req.ip
        });

        res.json({ status: true, message: 'تم تحديث بيانات المستخدم وصلاحياته بنجاح', data: user });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.deleteUserPermanently = async (req, res) => {
    try {
        // التأكد من أن الاتصال بقاعدة البيانات جاهز
        if (mongoose.connection.readyState !== 1) {
            return res.status(500).json({ status: false, message: 'قاعدة البيانات غير متصلة حالياً، يرجى المحاولة مرة أخرى' });
        }

        const { userId } = req.params;
        const { reason } = req.body;

        if (!reason) {
            return res.status(400).json({ status: false, message: 'يجب ذكر سبب الحذف النهائي' });
        }
        const user = await User.findById(userId).lean();
        if (!user) return res.status(404).json({ status: false, message: 'المستخدم غير موجود' });
        if (user.role === 'superadmin') return res.status(403).json({ status: false, message: 'لا يمكن حذف حساب سوبر أدمن' });

        const cid = user.customerId;

        // الحذف النهائي بيمسح بيانات الشركة كلها بالـcustomerId.
        // لو الشركة فيها أكتر من مستخدم، الحذف هنا هيضيّع بيانات باقي الأعضاء — فبنمنعه.
        const companyUsers = await User.countDocuments({ customerId: cid });
        if (companyUsers > 1) {
            return res.status(400).json({
                status: false,
                message: 'الحساب ده عضو في شركة فيها مستخدمين تانيين. شيل وصوله من صفحة «المستخدمون» عند الأدمن، أو احذف باقي أعضاء الشركة الأول لو عايز تمسح الشركة كلها.'
            });
        }

        // تنفيذ الحذف المتسلسل لجميع البيانات المرتبطة بالكود التعريفي للعميل (customerId)
        // نقوم بتنفيذ العمليات بشكل متتابع لضمان أقصى درجات التوافق مع مختلف إصدارات وإعدادات MongoDB
        await Item.deleteMany({ customerId: cid });
        await SaleInvoice.deleteMany({ customerId: cid });
        await Purchase.deleteMany({ customerId: cid });
        await Expense.deleteMany({ customerId: cid });
        await Subscription.deleteMany({ customerId: cid });
        await Transaction.deleteMany({ customerId: cid });
        await InvoiceFile.deleteMany({ customerId: cid });
        
        // حذف المستخدم نفسه في النهاية
        await User.findByIdAndDelete(userId);

        // تسجيل العملية في سجل التدقيق (AuditLog)
        await AuditLog.create({
            action: 'PERMANENT_DELETE_USER',
            customerId: cid,
            details: { 
                reason, 
                username: user.username,
                companyName: user.companyName,
                performedBy: req.user.username 
            },
            ipAddress: req.ip
        });

        res.json({ status: true, message: 'تم حذف المستخدم وكافة بياناته نهائياً بنجاح' });
    } catch (error) {
        console.error('Error in permanent delete:', error);
        res.status(500).json({ status: false, message: error.message });
    }
};

// --- إدارة الاشتراكات والمدفوعات ---

// --- إدارة الاشتراكات والمدفوعات ---
exports.approveTransaction = async (req, res) => {
    try {
        const { transactionId } = req.params;
        const { notes = 'تم القبول من قبل الإدارة' } = req.body; // جعل notes اختيارية بقيمة افتراضية

        const transaction = await Transaction.findById(transactionId);
        if (!transaction) return res.status(404).json({ status: false, message: 'المعاملة غير موجودة' });
        if (transaction.status !== 'pending') return res.status(400).json({ status: false, message: 'المعاملة تمت معالجتها بالفعل' });

        // تفعيل الاشتراك (مناداة الوظيفة الموجودة أو إعادة كتابتها هنا لضمان التدقيق)
        const Plan = require('../models/Plan');
        const dbPlan = await Plan.findOne({ id: transaction.planRequested }).lean();
        
        // التجديد يمتد من تاريخ الانتهاء الحالي إذا كان الاشتراك ما زال سارياً
        const existingSub = await Subscription.findOne({ customerId: transaction.customerId }).lean();
        const now = new Date();
        const baseDate = existingSub && existingSub.endDate && new Date(existingSub.endDate) > now
            ? new Date(existingSub.endDate)
            : now;
        const durationDays = (dbPlan && dbPlan.durationDays) || 30;
        const endDate = new Date(baseDate.getTime() + durationDays * 24 * 60 * 60 * 1000);

        await Subscription.findOneAndUpdate(
            { customerId: transaction.customerId },
            {
                planType: transaction.planRequested,
                status: 'active',
                endDate,
                limits: dbPlan ? dbPlan.limits : { maxItems: 200, maxSales: 200, maxExpenses: 200, maxAiTokensPerCycle: 50000 },
                ...(existingSub ? {} : { startDate: now })
            },
            { upsert: true }
        );

        transaction.status = 'completed';
        transaction.processedBy = req.user.username;
        transaction.processedAt = new Date();
        transaction.notes = notes || 'تم القبول من قبل الإدارة';
        await transaction.save();

        await AuditLog.create({
            action: 'APPROVE_PAYMENT',
            customerId: transaction.customerId,
            details: { transactionId, amount: transaction.amount, plan: transaction.planRequested },
            ipAddress: req.ip
        });

        res.json({ status: true, message: 'تم قبول الدفعة وتفعيل الاشتراك بنجاح' });

        // إرسال تنبيه للمستخدم بالقبول
        await createNotification(
            transaction.customerId,
            `تهانينا! تم قبول طلب اشتراكك وتفعيل خطة ${transaction.planRequested} بنجاح.`,
            'subscription_approval',
            { transactionId: transaction._id, planType: transaction.planRequested }
        );
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.rejectTransaction = async (req, res) => {
    try {
        const { transactionId } = req.params;
        const { reason } = req.body;

        if (!reason) return res.status(400).json({ status: false, message: 'يجب ذكر سبب الرفض' });

        const transaction = await Transaction.findById(transactionId);
        if (!transaction) return res.status(404).json({ status: false, message: 'المعاملة غير موجودة' });
        if (transaction.status !== 'pending') return res.status(400).json({ status: false, message: 'المعاملة تمت معالجتها بالفعل' });

        transaction.status = 'failed';
        transaction.processedBy = req.user.username;
        transaction.processedAt = new Date();
        transaction.notes = `مرفوض: ${reason}`;
        await transaction.save();

        await AuditLog.create({
            action: 'REJECT_PAYMENT',
            customerId: transaction.customerId,
            details: { transactionId, reason },
            ipAddress: req.ip
        });

        res.json({ status: true, message: 'تم رفض الدفعة بنجاح' });

        // إرسال تنبيه للمستخدم بالرفض مع السبب
        await createNotification(
            transaction.customerId,
            `نأسف، تم رفض طلب اشتراكك. السبب: ${reason}`,
            'subscription_rejection',
            { transactionId: transaction._id, reason }
        );
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// --- إدارة خطط الاشتراك ---
exports.createPlan = async (req, res) => {
    try {
        const plan = await Plan.create(req.body);
        res.status(201).json({ status: true, data: plan });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.getPlans = async (req, res) => {
    try {
        const plans = await Plan.find().sort({ price: 1 }).lean();
        res.json({ status: true, data: plans });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.updatePlan = async (req, res) => {
    try {
        const plan = await Plan.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true });
        if (!plan) {
            return res.status(404).json({ status: false, message: 'الخطة غير موجودة' });
        }
        // مزامنة حدود الاشتراكات النشطة على نفس الخطة
        if (plan.limits) {
            await Subscription.updateMany({ planType: plan.id }, { $set: { limits: plan.limits } });
        }
        res.json({ status: true, data: plan, message: 'تم تحديث الخطة بنجاح' });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.deletePlan = async (req, res) => {
    try {
        const plan = await Plan.findByIdAndDelete(req.params.id);
        if (!plan) {
            return res.status(404).json({ status: false, message: 'الخطة غير موجودة' });
        }
        res.json({ status: true, message: 'تم حذف الخطة بنجاح' });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

// --- إدارة الاشتراكات والمدفوعات ---
exports.getAllTransactions = async (req, res) => {
    try {
        const transactions = await Transaction.aggregate([
            {
                $lookup: {
                    from: 'users',
                    localField: 'customerId',
                    foreignField: 'customerId',
                    as: 'user'
                }
            },
            {
                $unwind: {
                    path: '$user',
                    preserveNullAndEmptyArrays: true
                }
            },
            {
                $project: {
                    _id: 1,
                    customerId: 1,
                    amount: 1,
                    paymentMethod: 1,
                    status: 1,
                    referenceNumber: 1,
                    planRequested: 1,
                    notes: 1,
                    processedBy: 1,
                    processedAt: 1,
                    createdAt: 1,
                    'user.username': 1,
                    'user.email': 1,
                    'user.companyName': 1
                }
            },
            { $sort: { createdAt: -1 } }
        ]);

        res.json({ status: true, data: transactions });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.updateUserSubscription = async (req, res) => {
    try {
        const { userId } = req.params;
        const { planType, status, endDate, reason } = req.body;

        if (!reason) return res.status(400).json({ status: false, message: 'يجب ذكر سبب التعديل اليدوي' });

        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ status: false, message: 'المستخدم غير موجود' });

        let plan = null;
        if (planType) {
            plan = await Plan.findOne({ id: planType }).lean();
            if (!plan) return res.status(400).json({ status: false, message: `نوع الخطة غير صالح: ${planType} غير موجود` });
        }

        const updateData = {};
        if (planType) {
            updateData.planType = planType;
            updateData.limits = plan.limits;
        }
        if (status) updateData.status = status;
        if (endDate) updateData.endDate = new Date(endDate);

        const subscription = await Subscription.findOneAndUpdate(
            { customerId: user.customerId },
            updateData,
            { upsert: true, new: true }
        );

        // تسجيل العملية في AuditLog
        await AuditLog.create({
            action: 'MANUAL_SUBSCRIPTION_UPDATE',
            customerId: user.customerId,
            details: { 
                planType, 
                status, 
                reason, 
                performedBy: req.user.username 
            },
            ipAddress: req.ip
        });

        res.json({ 
            status: true, 
            message: 'تم تحديث بيانات الاشتراك بنجاح', 
            data: subscription 
        });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.getAuditLogs = async (req, res) => {
    try {
        const logs = await AuditLog.find().sort({ createdAt: -1 }).limit(100).lean();
        res.json({ status: true, data: logs });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.deleteAuditLogs = async (req, res) => {
    try {
        const { logIds } = req.body;
        if (!logIds || !Array.isArray(logIds)) {
            return res.status(400).json({ status: false, message: 'معرّفات السجلات غير صالحة' });
        }

        await AuditLog.deleteMany({ _id: { $in: logIds } });

        res.json({ status: true, message: 'تم حذف سجلات التدقيق بنجاح' });
    } catch (error) {
        res.status(500).json({ status: false, message: error.message });
    }
};

exports.getUserUsageStats = async (req, res) => {
    try {
        const { userId } = req.params;
        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ status: false, message: 'المستخدم غير موجود' });
        }

        const customerId = user.customerId;

        // 1. حساب إحصائيات الموارد المخزنية للنظام الرئيسي
        const [itemsCount, salesCount, suppliersCount, clientsCount] = await Promise.all([
            Item.countDocuments({ customerId }),
            SaleInvoice.countDocuments({ customerId }),
            Supplier.countDocuments({ customerId }),
            Client.countDocuments({ customerId })
        ]);

        // 2. جلب إحصائيات الذكاء الاصطناعي من سيرفر الـ AI
        let aiUsage = {
            totalTokens: 0,
            promptTokens: 0,
            completionTokens: 0,
            requests: {
                minute: 0,
                hour: 0,
                day: 0,
                week: 0,
                month: 0
            }
        };

        try {
            const aiBackendUrl = process.env.AI_BACKEND_URL || 'https://makhzangy-ai.vercel.app';
            const authHeader = req.headers.authorization;
            const response = await axios.get(`${aiBackendUrl}/api/ai/admin/usage/${customerId}?userId=${user._id}&customerId=${customerId}`, {
                headers: { Authorization: authHeader },
                timeout: 5000
            });
            if (response.data?.success && response.data?.data) {
                aiUsage = response.data.data;
            }
        } catch (aiErr) {
            console.error('Failed to fetch AI usage details from AI backend:', aiErr.message);
        }

        return res.json({
            status: true,
            data: {
                user: {
                    id: user._id,
                    username: user.username,
                    companyName: user.companyName,
                    customerId: user.customerId,
                    createdAt: user.createdAt
                },
                resources: {
                    itemsCount,
                    salesCount,
                    suppliersCount,
                    clientsCount
                },
                aiUsage
            }
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message });
    }
};
