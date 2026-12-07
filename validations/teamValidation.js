const Joi = require('joi');

// الأدوار اللي الأدمن يقدر يديها لعضو في شركته (مفيش superadmin ولا owner)
const TEAM_ROLES = ['admin', 'editor', 'viewer'];

const teamMemberCreateSchema = Joi.object({
    username: Joi.string().trim().min(3).max(30).required().messages({
        'string.empty': 'اسم المستخدم مطلوب',
        'string.min': 'اسم المستخدم لازم 3 حروف على الأقل',
        'string.max': 'اسم المستخدم أطول من 30 حرف',
        'any.required': 'اسم المستخدم مطلوب'
    }),
    email: Joi.string().trim().lowercase().email({ tlds: false }).max(120).required().messages({
        'string.empty': 'الإيميل مطلوب',
        'string.email': 'اكتب إيميل صحيح',
        'any.required': 'الإيميل مطلوب'
    }),
    password: Joi.string().min(6).max(120).required().messages({
        'string.empty': 'كلمة المرور مطلوبة',
        'string.min': 'كلمة المرور لازم 6 حروف على الأقل',
        'any.required': 'كلمة المرور مطلوبة'
    }),
    role: Joi.string().valid(...TEAM_ROLES).default('viewer').messages({
        'any.only': 'الدور لازم يكون admin أو editor أو viewer'
    })
});

const teamMemberRoleSchema = Joi.object({
    role: Joi.string().valid(...TEAM_ROLES).required().messages({
        'any.only': 'الدور لازم يكون admin أو editor أو viewer',
        'any.required': 'الدور مطلوب'
    })
});

module.exports = { teamMemberCreateSchema, teamMemberRoleSchema, TEAM_ROLES };
