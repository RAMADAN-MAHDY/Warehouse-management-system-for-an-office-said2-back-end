const User = require('../models/User');
const cache = require('../utils/cache');
const Subscription = require('../models/Subscription');
const Plan = require('../models/Plan');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { generateUniqueCustomerId } = require('../utils/generateCustomerId');

const generateToken = (id, tokenVersion = 0) => {
    return jwt.sign({ id, v: Number(tokenVersion) || 0 }, process.env.JWT_SECRET, { expiresIn: '7d' });
};

exports.registerUser = async (req, res) => {
    try {
        // الدور مش بيتاخد من الطلب أبدًا — أي حساب جديد بيبقى admin افتراضيًا
        const { username, password, companyName, email } = req.body;
// console.log("----------------------------------------------");
// console.log(role);
        const userExists = await User.findOne({ username });
        if (userExists) {
            return res.status(400).json({ status: false, message: 'اسم المستخدم موجود بالفعل', data: null });
        }

        const normalizedEmail = email ? String(email).trim().toLowerCase() : undefined;
        if (normalizedEmail) {
            const emailExists = await User.findOne({ email: normalizedEmail });
            if (emailExists) {
                return res.status(400).json({ status: false, message: 'الإيميل مستخدم بالفعل', data: null });
            }
        }

        // توليد معرف عميل فريد
        const customerId = await generateUniqueCustomerId(User);

        const user = await User.create({
            username,
            password,
            customerId,
            companyName: companyName || '',
            ...(normalizedEmail ? { email: normalizedEmail } : {}),
        });

        // إنشاء اشتراك تجريبي مجاني لمدة شهر
        const endDate = new Date();
        endDate.setDate(endDate.getDate() + 30);

        const freePlan = await Plan.findOne({ id: 'free' }).lean();
        await Subscription.create({
            customerId,
            planType: 'free',
            status: 'active',
            startDate: new Date(),
            endDate,
            limits: freePlan && freePlan.limits ? freePlan.limits : {
                maxItems: 200,
                maxSales: 200,
                maxExpenses: 200,
                maxAiTokensPerCycle: 50000
            }
        });

        const token = generateToken(user._id, user.tokenVersion);

        return res.status(201).json({
            status: true,
            message: 'تم إنشاء الحساب بنجاح',
            data: {
                user: user.toJSON(),
                customerId,
                token // إعادة التوكن في الجسم لدعم استقرار الـ Session
            }
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.loginUser = async (req, res) => {
    try {
        const { username, password } = req.body;

        const user = await User.findOne({ username }).select("+password");
        if (!user) {
            return res.status(400).json({ status: false, message: 'اسم المستخدم أو كلمة المرور غير صحيحة', data: null });
        }
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            return res.status(400).json({ status: false, message: 'اسم المستخدم أو كلمة المرور غير صحيحة', data: null });
        }

        const token = generateToken(user._id, user.tokenVersion);

        // العضو بياخد اسم شركة صاحب الشركة (مش اسمه هو)
        const userJson = user.toJSON();
        userJson.companyName = await resolveCompanyName(user);

        return res.status(200).json({
            status: true,
            message: 'تم تسجيل الدخول بنجاح',
            data: {
                user: userJson,
                customerId: user.customerId,
                token // إعادة التوكن في الجسم لدعم استقرار الـ Session
            }
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

// اسم الشركة مصدره صاحب الشركة (admin) مش العضو — عشان كل الأعضاء يشوفوا نفس الاسم
const resolveCompanyName = async (user) => {
    if (!user) return '';
    if (user.role === 'admin' || user.role === 'superadmin') return user.companyName || '';
    const companyAdmin = await User.findOne({ customerId: user.customerId, role: 'admin' }).select('companyName').lean();
    return (companyAdmin && companyAdmin.companyName) || user.companyName || '';
};

exports.getMe = async (req, res) => {
    try {
        const companyName = await resolveCompanyName(req.user);
        return res.status(200).json({
            status: true,
            message: 'بيانات المستخدم',
            data: {
                user: { ...(req.user.toObject ? req.user.toObject() : req.user), companyName },
                customerId: req.user.customerId,
                companyName
            }
        });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message, data: null });
    }
};

exports.logoutUser = async (req, res) => {
    try {
        // بنزوّد رقم نسخة التوكن، فأي توكن قديم بيرجع 401 بعد الخروج
        if (req.user && req.user._id) {
            await User.updateOne({ _id: req.user._id }, { $inc: { tokenVersion: 1 } });
            // طرد فوري من الكاش عشان الخروج يلغي التوكن القديم في نفس اللحظة
            cache.del(`user:${req.user._id}`);
        }
        return res.json({ status: true, message: 'تم تسجيل الخروج' });
    } catch (error) {
        return res.status(500).json({ status: false, message: error.message });
    }
};
