const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const Item = require('../models/Item');
const SaleInvoice = require('../models/SaleInvoice');
const { withTransactionRetry } = require('../utils/retryTransaction');

beforeAll(async () => await dbHandler.connectReplSet(), 120000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

const conflictError = () => Object.assign(new Error('WriteConflict error: this operation conflicted with another operation'), { code: 112 });

const fakeRes = () => {
    const out = { status: 200, body: undefined, sent: false };
    const res = {
        status(code) { out.status = code; return res; },
        json(body) { out.body = body; out.sent = true; return res; },
        send(body) { out.body = body; out.sent = true; return res; },
        setHeader() { return res; },
        getHeader() { return undefined; },
        end() { out.sent = true; return res; },
        headersSent: false,
        locals: {},
    };
    return { res, out };
};

describe('سياسة إعادة المحاولة', () => {
    test('بتحاول 10 مرات وبعدين 503 برسالة السيرفر مشغول', async () => {
        let calls = 0;
        const wrapped = withTransactionRetry(async (req, res) => { calls += 1; throw conflictError(); });
        const { res, out } = fakeRes();
        const startedAt = Date.now();
        await wrapped({}, res);
        const elapsed = Date.now() - startedAt;
        expect(calls).toBe(10);
        expect(out.status).toBe(503);
        expect(out.body.type).toBe('SERVER_BUSY');
        expect(out.body.message).toBe('السيرفر مشغول، جرّب تاني.');
        // الفواصل الأسية بتخلي الإجمالي في حدود 2-3 ثواني مش أطول
        expect(elapsed).toBeGreaterThan(1000);
        expect(elapsed).toBeLessThan(3500);
    }, 20000);

    test('بتنجح لو التعارض خف بعد محاولتين', async () => {
        let calls = 0;
        const wrapped = withTransactionRetry(async (req, res) => {
            calls += 1;
            if (calls <= 2) throw conflictError();
            return res.status(201).json({ status: true, message: 'تم' });
        });
        const { res, out } = fakeRes();
        await wrapped({}, res);
        expect(calls).toBe(3);
        expect(out.status).toBe(201);
    }, 20000);

    test('الخطأ غير المؤقت بيرجع 500 زي الأول من غير إعادة محاولة', async () => {
        let calls = 0;
        const wrapped = withTransactionRetry(async (req, res) => { calls += 1; throw new Error('حاجة غلط'); });
        const { res, out } = fakeRes();
        await wrapped({}, res);
        expect(calls).toBe(1);
        expect(out.status).toBe(500);
    });
});

describe('تعديل/حذف الفاتورة والدفعات ملفوفين بالـretry', () => {
    let seq = 0;
    async function tenant() {
        seq += 1;
        const username = `rp${seq}`;
        await request(app).post('/api/auth/register').send({ username, password: 'password123', companyName: 'RP Co', email: `rp${seq}${Date.now()}@test.com` });
        const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
        const auth = { Authorization: `Bearer ${login.body.data.token}` };
        return {
            post: (u, b) => request(app).post(u).set(auth).send(b),
            put: (u, b) => request(app).put(u).set(auth).send(b),
            del: (u) => request(app).delete(u).set(auth),
        };
    }
    async function makeSale(c, qty = 2) {
        await c.post('/api/items', { modelNumber: 'RP-1', name: 'صنف', quantity: 10, price: 100, costPrice: 50, customer: 'م' });
        const s = await c.post('/api/sales', { modelNumber: 'RP-1', name: 'صنف', quantity: qty, price: 100, paidAmount: 0 });
        expect(s.status).toBe(201);
        return s.body.data;
    }

    test('تعديل فاتورة: 200 والكمية بتتعدل', async () => {
        const c = await tenant();
        const sale = await makeSale(c);
        const r = await c.put(`/api/sales/${sale._id}`, { quantity: 3, price: 100, paidAmount: 0 });
        expect(r.status).toBe(200);
        expect((await Item.findOne({ modelNumber: 'RP-1' })).quantity).toBe(7);
    }, 20000);

    test('دفعة على فاتورة: 200', async () => {
        const c = await tenant();
        const sale = await makeSale(c);
        const acc = await c.post('/api/treasury/accounts', { name: 'الخزينة الرئيسية', type: 'cash', openingBalance: 0 });
        expect(acc.status).toBe(201);
        const r = await c.post(`/api/sales/${sale._id}/payment`, { amount: 50, accountId: acc.body.data._id });
        expect(r.status).toBe(200);
        expect((await SaleInvoice.findById(sale._id)).paidAmount).toBe(50);
    }, 20000);

    test('حذف فاتورة: 200 والمخزون بيرجع', async () => {
        const c = await tenant();
        const sale = await makeSale(c);
        const r = await c.del(`/api/sales/${sale._id}`);
        expect(r.status).toBe(200);
        expect((await Item.findOne({ modelNumber: 'RP-1' })).quantity).toBe(10);
        expect(await SaleInvoice.countDocuments({})).toBe(0);
    }, 20000);
});
