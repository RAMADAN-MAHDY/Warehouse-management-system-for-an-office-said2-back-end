const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { TEAM_ROLES } = require('../validations/teamValidation');

/**
 * إدارة أعضاء فريق الشركة.
 * الفكرة: الشركة = customerId. صاحب الشركة (admin) هو اللي بيضيف أعضاء بنفس الـcustomerId،
 * فكل الأعضاء بيشوفوا نفس بيانات الشركة، والفرق بينهم بس في الصلاحيات (admin / editor / viewer).
 * كل الاستعلامات هنا متفلترة بالـcustomerId بتاع اللي داخل، فمستحيل حد يوصل لعضو في شركة تانية.
 */

// الحقول اللي بنرجّعها للواجهة (عمرنا ما نرجّع الباسورد)
const MEMBER_FIELDS = 'username email role isBanned createdAt';

// كود خطأ التكرار في MongoDB
const isDuplicateOn = (err, field) => Boolean(err && err.code === 11000 && err.keyPattern && err.keyPattern[field]);

/**
 * فهرس التفرد القديم على users.customerId كان بيمنع أكتر من مستخدم في نفس الشركة.
 * بنشيله مرة واحدة بس عند أول محاولة إضافة عضو (ونسجّل ده في اللوج)، وبعد كده الإضافة بتعدي عادي.
 */
const dropLegacyCustomerIdUniqueIndex = async () => {
    try {
        const indexes = await User.collection.indexes();
        const legacy = indexes.find((idx) => idx.key && idx.key.customerId === 1 && idx.unique);
        if (!legacy) return false;
        await User.collection.dropIndex(legacy.name);
        console.log(`[team] removed legacy unique index "${legacy.name}" on users.customerId`);
        return true;
    } catch (error) {
        // مش مشكلة لو ماعرفناش (مثلاً الفهرس مش موجود) — الإضافة هتكمّل وهتفشل لو فيه مشكلة حقيقية
        console.error('[team] could not drop legacy customerId index:', error.message);
        return false;
    }
};

const writeAudit = (req, action, details) =>
    AuditLog.create({
        customerId: req.customerId,
        action,
        performedBy: req.user ? req.user.username : undefined,
        details,
    }).catch((error) => console.error('[team] audit log failed:', error.message));

// GET /api/team — كل أعضاء الشركة
exports.listTeamMembers = async (req, res) => {
    try {
        const members = await User.find({ customerId: req.customerId, role: { $ne: 'superadmin' } })
            .select(MEMBER_FIELDS)
            .sort({ createdAt: 1 })
            .lean();

        return res.status(200).json({
            status: true,
            message: 'تم جلب أعضاء الفريق',
            data: members.map((m) => ({ ...m, isSelf: String(m._id) === String(req.user._id) })),
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// POST /api/team — إضافة عضو جديد لنفس الشركة
exports.addTeamMember = async (req, res) => {
    try {
        const { username, email, password, role } = req.body;
        const normalizedEmail = String(email).trim().toLowerCase();

        if (!TEAM_ROLES.includes(role)) {
            return res.status(400).json({ status: false, message: 'الدور لازم يكون admin أو editor أو viewer', data: null });
        }

        // اسم المستخدم والإيميل فريدين على مستوى النظام كله (زي التسجيل العادي)
        if (await User.findOne({ username })) {
            return res.status(400).json({ status: false, message: 'اسم المستخدم موجود بالفعل', data: null });
        }
        if (await User.findOne({ email: normalizedEmail })) {
            return res.status(400).json({ status: false, message: 'الإيميل مستخدم بالفعل', data: null });
        }

        // نفس customerId بتاع الأدمن: العضو بيدخل على بيانات نفس الشركة
        const payload = {
            username,
            password, // بيتشفر أوتوماتيك في pre('save') بتاع موديل المستخدم
            email: normalizedEmail,
            customerId: req.customerId,
            companyName: (req.user && req.user.companyName) || '',
            role,
        };

        let member;
        try {
            member = await User.create(payload);
        } catch (error) {
            // أول عضو بيضيفه الأدمن: بنشيل فهرس التفرد القديم ونحاول تاني مرة واحدة
            if (isDuplicateOn(error, 'customerId') && (await dropLegacyCustomerIdUniqueIndex())) {
                member = await User.create(payload);
            } else {
                throw error;
            }
        }

        await writeAudit(req, 'ADD_TEAM_MEMBER', { username: member.username, role: member.role, email: member.email });

        return res.status(201).json({
            status: true,
            message: 'تمت إضافة العضو',
            data: { _id: member._id, username: member.username, email: member.email, role: member.role, isBanned: member.isBanned, isSelf: false },
        });
    } catch (error) {
        if (isDuplicateOn(error, 'username')) {
            return res.status(400).json({ status: false, message: 'اسم المستخدم موجود بالفعل', data: null });
        }
        if (isDuplicateOn(error, 'email')) {
            return res.status(400).json({ status: false, message: 'الإيميل مستخدم بالفعل', data: null });
        }
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// PUT /api/team/:id/role — تغيير دور عضو
exports.updateTeamMemberRole = async (req, res) => {
    try {
        const { role } = req.body;

        const member = await User.findOne({ _id: req.params.id, customerId: req.customerId }).select(MEMBER_FIELDS);
        if (!member) {
            return res.status(404).json({ status: false, message: 'العضو غير موجود', data: null });
        }

        // العضو ما يقدرش يغيّر دوره بنفسه (ولا الأدمن يغيّر دوره بنفسه — عشان مايقفلش الشركة بالغلط)
        if (String(member._id) === String(req.user._id)) {
            return res.status(403).json({ status: false, message: 'ما ينفعش تغيّر دورك بنفسك', data: null });
        }
        if (member.role === 'superadmin') {
            return res.status(403).json({ status: false, message: 'ما ينفعش تعدّل حساب سوبر أدمن', data: null });
        }
        if (member.role === role) {
            return res.status(200).json({ status: true, message: 'الدور زي ما هو', data: member });
        }

        // لازم يفضل أدمن واحد على الأقل في الشركة
        if (member.role === 'admin') {
            const admins = await User.countDocuments({ customerId: req.customerId, role: 'admin' });
            if (admins <= 1) {
                return res.status(400).json({ status: false, message: 'لازم يفضل أدمن واحد على الأقل في الشركة', data: null });
            }
        }

        const oldRole = member.role;
        await User.updateOne({ _id: member._id, customerId: req.customerId }, { role });
        await writeAudit(req, 'UPDATE_TEAM_ROLE', { username: member.username, oldRole, newRole: role });

        return res.status(200).json({ status: true, message: 'تم تحديث الدور', data: { ...member.toObject(), role } });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// DELETE /api/team/:id — شيل وصول عضو (حذف الحساب)
exports.removeTeamMember = async (req, res) => {
    try {
        const member = await User.findOne({ _id: req.params.id, customerId: req.customerId }).select(MEMBER_FIELDS);
        if (!member) {
            return res.status(404).json({ status: false, message: 'العضو غير موجود', data: null });
        }
        if (String(member._id) === String(req.user._id)) {
            return res.status(403).json({ status: false, message: 'ما ينفعش تشيل وصولك بنفسك', data: null });
        }
        if (member.role === 'superadmin') {
            return res.status(403).json({ status: false, message: 'ما ينفعش تحذف حساب سوبر أدمن', data: null });
        }
        if (member.role === 'admin') {
            const admins = await User.countDocuments({ customerId: req.customerId, role: 'admin' });
            if (admins <= 1) {
                return res.status(400).json({ status: false, message: 'لازم يفضل أدمن واحد على الأقل في الشركة', data: null });
            }
        }

        // الحساب نفسه هو اللي بيتشال؛ بيانات الشركة كلها متخزنة بالـcustomerId فمش بتتأثر
        await User.deleteOne({ _id: member._id, customerId: req.customerId });
        await writeAudit(req, 'REMOVE_TEAM_MEMBER', { username: member.username, role: member.role });

        return res.status(200).json({ status: true, message: 'تم شيل الوصول', data: { _id: member._id } });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};
