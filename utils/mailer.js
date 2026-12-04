const nodemailer = require('nodemailer');

/**
 * ترانسبورتر واحد لكل عملية (serverless) — محفوظ على global
 * عشان ما نعملش اتصال SMTP جديد مع كل cold start.
 */
const getTransporter = () => {
    if (global._mailTransporter) return global._mailTransporter;

    const host = process.env.SMTP_HOST;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    if (!host || !user || !pass) {
        console.warn('SMTP غير مهيأ (SMTP_HOST/SMTP_USER/SMTP_PASS) — الإيميلات مش هتتبعت');
        return null;
    }

    const port = Number(process.env.SMTP_PORT || 465);
    global._mailTransporter = nodemailer.createTransport({
        host,
        port,
        secure: String(process.env.SMTP_SECURE || (port === 465 ? 'true' : 'false')) === 'true',
        auth: { user, pass },
    });
    return global._mailTransporter;
};

const getFrom = () => process.env.MAIL_FROM || process.env.SMTP_USER;

/**
 * إرسال إيميل عام. بيرجع true لو اتبعت، false لو SMTP مش مهيأ أو حصل خطأ.
 * ما بيرميش exception عشان ما يوقعش الـrequest.
 */
const sendMail = async ({ to, subject, text, html }) => {
    try {
        const transporter = getTransporter();
        if (!transporter) return false;
        await transporter.sendMail({ from: getFrom(), to, subject, text, html });
        return true;
    } catch (error) {
        console.error('فشل إرسال الإيميل:', error.message);
        return false;
    }
};

const sendPasswordResetEmail = async (to, resetLink, ttlMinutes = 60) => {
    const subject = 'استرجاع كلمة المرور — المخزنجي';
    const text = [
        'وصلنا طلب لإعادة تعيين كلمة المرور على حسابك في نظام المخزنجي.',
        '',
        'اللينك: ' + resetLink,
        '',
        'اللينك صالح لمدة ' + ttlMinutes + ' دقيقة ويشتغل مرة واحدة فقط.',
        'لو ما طلبتش استرجاع كلمة المرور، تجاهل الرسالة — كلمة مرورك مش هتتغير.',
    ].join('\n');

    const html = [
        '<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;line-height:1.8;color:#111">',
        '<h2 style="color:#1d4ed8">استرجاع كلمة المرور — المخزنجي</h2>',
        '<p>وصلنا طلب لإعادة تعيين كلمة المرور على حسابك.</p>',
        '<p><a href="' + resetLink + '" style="background:#1d4ed8;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">تعيين كلمة مرور جديدة</a></p>',
        '<p style="font-size:13px;color:#555">أو انسخ اللينك:<br/>' + resetLink + '</p>',
        '<p style="font-size:13px;color:#555">اللينك صالح لمدة ' + ttlMinutes + ' دقيقة ويشتغل مرة واحدة فقط.</p>',
        '<p style="font-size:13px;color:#555">لو ما طلبتش الاسترجاع، تجاهل الرسالة — كلمة مرورك مش هتتغير.</p>',
        '</div>',
    ].join('\n');

    return sendMail({ to, subject, text, html });
};

module.exports = { sendMail, sendPasswordResetEmail };
