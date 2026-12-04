const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const User = require('../models/User');
const { hashToken } = require('../utils/resetToken');

jest.mock('../utils/mailer', () => ({
    sendMail: jest.fn().mockResolvedValue(true),
    sendPasswordResetEmail: jest.fn().mockResolvedValue(true),
}));
const mailer = require('../utils/mailer');

beforeAll(async () => await dbHandler.connect(), 30000);
afterEach(async () => {
    await dbHandler.clearDatabase();
    jest.clearAllMocks();
});
afterAll(async () => await dbHandler.closeDatabase());

const register = (body) => request(app).post('/api/auth/register').send(body);

const tokenFromLastEmail = () => {
    const call = mailer.sendPasswordResetEmail.mock.calls[mailer.sendPasswordResetEmail.mock.calls.length - 1];
    const link = call[1];
    const m = link.match(/token=([a-f0-9]{64})/);
    return m ? m[1] : null;
};

describe('Email في التسجيل', () => {
    it('1) register بإيميل → 201 والإيميل متخزن lowercase', async () => {
        const res = await register({ username: 'user1', password: 'password123', companyName: 'C', email: 'User1@Example.COM' });
        expect(res.statusCode).toBe(201);
        expect(res.body.data.user.email).toBe('user1@example.com');
        const dbUser = await User.findOne({ username: 'user1' });
        expect(dbUser.email).toBe('user1@example.com');
    });

    it('2) register بإيميل مكرر → 400', async () => {
        await register({ username: 'user1', password: 'password123', email: 'dup@example.com' });
        const res = await register({ username: 'user2', password: 'password123', email: 'dup@example.com' });
        expect(res.statusCode).toBe(400);
        expect(res.body.message).toContain('الإيميل مستخدم بالفعل');
    });

    it('3) register من غير إيميل → 201 (الإيميل لسه اختياري في المرحلة دي)', async () => {
        const res = await register({ username: 'user3', password: 'password123' });
        expect(res.statusCode).toBe(201);
        const dbUser = await User.findOne({ username: 'user3' });
        expect(dbUser.email).toBeUndefined();
    });
});

describe('استرجاع كلمة المرور', () => {
    const email = 'reset@example.com';
    beforeEach(async () => {
        await register({ username: 'resetuser', password: 'oldpassword', email });
    });

    it('4) forgot-password لإيميل موجود → 200 + توكن متخزن كهاش + الإيميل اتبعت', async () => {
        const res = await request(app).post('/api/auth/forgot-password').send({ email });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toContain('لو الإيميل ده مسجل');

        const raw = tokenFromLastEmail();
        expect(raw).toBeTruthy();
        expect(mailer.sendPasswordResetEmail).toHaveBeenCalledTimes(1);

        const user = await User.findOne({ email }).select('+passwordResetTokenHash +passwordResetExpiresAt');
        expect(user.passwordResetTokenHash).toBe(hashToken(raw));
        expect(user.passwordResetTokenHash).not.toBe(raw); // مفيش توكن خام في الداتابيز
        expect(new Date(user.passwordResetExpiresAt).getTime()).toBeGreaterThan(Date.now());
    });

    it('5) forgot-password لإيميل مش موجود → 200 بنفس الرد ومفيش إيميل', async () => {
        const res = await request(app).post('/api/auth/forgot-password').send({ email: 'nobody@example.com' });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toContain('لو الإيميل ده مسجل');
        expect(mailer.sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    it('6) reset-password بتوكن صحيح → 200 والباسورد الجديد بيشتغل والقديم لأ', async () => {
        await request(app).post('/api/auth/forgot-password').send({ email });
        const raw = tokenFromLastEmail();

        const res = await request(app).post('/api/auth/reset-password').send({ token: raw, password: 'newpassword' });
        expect(res.statusCode).toBe(200);

        const newLogin = await request(app).post('/api/auth/login').send({ username: 'resetuser', password: 'newpassword' });
        expect(newLogin.statusCode).toBe(200);

        const oldLogin = await request(app).post('/api/auth/login').send({ username: 'resetuser', password: 'oldpassword' });
        expect(oldLogin.statusCode).toBe(400);

        const user = await User.findOne({ email }).select('+passwordResetTokenHash +passwordResetExpiresAt');
        expect(user.passwordResetTokenHash).toBeUndefined();
        expect(user.passwordResetExpiresAt).toBeUndefined();
    });

    it('7) إعادة استخدام نفس التوكن → 400', async () => {
        await request(app).post('/api/auth/forgot-password').send({ email });
        const raw = tokenFromLastEmail();

        const first = await request(app).post('/api/auth/reset-password').send({ token: raw, password: 'newpassword' });
        expect(first.statusCode).toBe(200);

        const second = await request(app).post('/api/auth/reset-password').send({ token: raw, password: 'anotherpass' });
        expect(second.statusCode).toBe(400);
        expect(second.body.message).toContain('اللينك غير صالح');
    });

    it('8) توكن منتهي → 400', async () => {
        await request(app).post('/api/auth/forgot-password').send({ email });
        const raw = tokenFromLastEmail();

        await User.updateOne({ email }, { $set: { passwordResetExpiresAt: new Date(Date.now() - 1000) } });

        const res = await request(app).post('/api/auth/reset-password').send({ token: raw, password: 'newpassword' });
        expect(res.statusCode).toBe(400);
    });

    it('9) طلبين ورا بعض بسرعة → إيميل واحد بس (cooldown 60 ثانية)', async () => {
        await request(app).post('/api/auth/forgot-password').send({ email });
        const second = await request(app).post('/api/auth/forgot-password').send({ email });
        expect(second.statusCode).toBe(200);
        expect(mailer.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    });
});
