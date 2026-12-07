// الليمتر بيتقرا وقت تحميل السيرفر، فبنضبط الحد قبل الـrequire
process.env.TEST_AUTH_RATE_LIMIT = '3';
const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');

beforeAll(async () => await dbHandler.connect(), 60000);
afterAll(async () => await dbHandler.closeDatabase());

describe('ليمتر /api/auth', () => {
    test('GET /me مايتحسبش، وlogin بيتحسب ويرجع 429 بعد الحد', async () => {
        await request(app).post('/api/auth/register').send({
            username: 'limuser', password: 'password123', companyName: 'Lim Co', email: 'lim@test.com',
        });
        const login = await request(app).post('/api/auth/login').send({ username: 'limuser', password: 'password123' });
        expect(login.status).toBe(200);
        const token = login.body.data.token;

        // 10 طلبات /me (أكتر من الحد 3) كلها لازم تعدّي
        for (let i = 0; i < 10; i++) {
            const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
            expect(me.status).toBe(200);
        }

        // register+login استهلكوا 2 من 3، فالتالت يعدّي والرابع يتحظر
        const third = await request(app).post('/api/auth/login').send({ username: 'limuser', password: 'wrong' });
        expect(third.status).not.toBe(429);
        const fourth = await request(app).post('/api/auth/login').send({ username: 'limuser', password: 'wrong' });
        expect(fourth.status).toBe(429);
        // الليمتر بقى لكل username: اسم تاني مش بيتأثر بحظر limuser
        const other = await request(app).post('/api/auth/register').send({ username: 'otheruser', password: 'password123', companyName: 'Other Co', email: 'other@test.com' });
        expect(other.status).not.toBe(429);
        // ونفس الاسم لسه محظور
        const sameAgain = await request(app).post('/api/auth/login').send({ username: 'limuser', password: 'password123' });
        expect(sameAgain.status).toBe(429);
    });
});
