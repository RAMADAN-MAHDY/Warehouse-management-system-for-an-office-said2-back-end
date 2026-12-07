const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
    customerId: {
        type: String,
        // مفيش unique: الشركة الواحدة ممكن يكون فيها أكتر من مستخدم (صاحب الشركة + أعضاء فريقه)
        // كلهم بنفس الـcustomerId، وبالتالي بيشوفوا نفس البيانات
        index: true,
        required: true,
        // أول حساب في الشركة بيتولّد له customerId جديد في authController، وأي عضو بياخد customerId الأدمن
    },
    username: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        minlength: 3,
        maxlength: 30
    },
    companyName: {
        type: String,
        trim: true,
        default: ''
    },
    password: {
        type: String,
        required: true,
        select: false,
        minlength: 6,
        maxlength: 120
    },
    email: {
        type: String,
        trim: true,
        lowercase: true,
        unique: true,
        sparse: true, // الحسابات القديمة من غير إيميل ما تتعارضش على الـunique index
        maxlength: 120
    },
    // استرجاع كلمة المرور: بنخزن هاش التوكن بس، مش التوكن نفسه
    passwordResetTokenHash: { type: String, select: false },
    passwordResetExpiresAt: { type: Date, select: false },
    passwordResetRequestedAt: { type: Date, select: false },
    role: {
        type: String,
        enum: ['superadmin', 'admin', 'editor', 'viewer','owner'],
        default: 'admin'
    },
    isBanned: {
        type: Boolean,
        default: false
    },
    // نسخة التوكن: بتزيد عند تسجيل الخروج فبيلغي أي توكن قديم
    tokenVersion: {
        type: Number,
        default: 0
    }
}, { timestamps: true });

userSchema.pre('save', async function (next) {
    if (!this.isModified('password')) return next();
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
});

userSchema.methods.toJSON = function () {
    const obj = this.toObject();
    delete obj.password;
    return obj;
};

module.exports = mongoose.model('User', userSchema);
