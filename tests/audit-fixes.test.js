const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const Subscription = require('../models/Subscription');
const SaleInvoice = require('../models/SaleInvoice');
const Client = require('../models/Client');
const Item = require('../models/Item');
const Counter = require('../models/Counter');
const User = require('../models/User');

beforeAll(async () => await dbHandler.connectReplSet(), 120000);
afterEach(async () => {
    jest.restoreAllMocks();
    await dbHandler.clearDatabase();
});
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant() {
    seq += 1;
    const username = `audit${seq}`;
    const reg = await request(app).post('/api/auth/register').send({
        username, password: 'password123', companyName: 'Audit Co', email: `audit${seq}${Date.now()}@test.com`,
    });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    return { token: login.body.data.token, customerId: reg.body.data.customerId, userId: reg.body.data.user?._id };
}
const api = (t) => ({
    get: (u) => request(app).get(u).set('Authorization', `Bearer ${t.token}`),
    post: (u, b) => request(app).post(u).set('Authorization', `Bearer ${t.token}`).send(b),
    put: (u, b) => request(app).put(u).set('Authorization', `Bearer ${t.token}`).send(b),
    del: (u) => request(app).delete(u).set('Authorization', `Bearer ${t.token}`),
});
async function makeItem(c, over = {}) {
    const r = await c.post('/api/items', {
        modelNumber: 'AUD-1', name: 'صنف', quantity: 50, price: 100, costPrice: 60, customer: 'مورد', ...over,
    });
    if (r.status !== 201) throw new Error('item: ' + JSON.stringify(r.body));
    return r.body.data;
}

describe('٥) تسجيل الخروج يلغي التوكن', () => {
    test('التوكن القديم بيرجع 401 بعد الخروج', async () => {
        const t = await tenant();
        const c = api(t);
        expect((await c.get('/api/items')).status).toBe(200);
        const out = await c.post('/api/auth/logout', {});
        expect(out.status).toBe(200);
        const after = await c.get('/api/items');
        expect(after.status).toBe(401);
        // توكن جديد بعد تسجيل الدخول بيلغي القديم وبيشتغل عادي
        const login = await request(app).post('/api/auth/login').send({ username: `audit${seq}`, password: 'password123' });
        const fresh = { token: login.body.data.token };
        expect((await api(fresh).get('/api/items')).status).toBe(200);
    });
});

describe('٤) الاشتراك المنتهي: قراءة وتصدير شغالين، كتابة ممنوعة', () => {
    test('GET بيفضل شغال وPOST بيرجع 402', async () => {
        const t = await tenant();
        const c = api(t);
        const item = await makeItem(c);
        await Subscription.updateOne({ customerId: t.customerId }, { $set: { endDate: new Date(Date.now() - 86400000) } });

        const list = await c.get('/api/items');
        expect(list.status).toBe(200);
        expect(list.body.data.length).toBe(1);
        expect((await c.get('/api/sales')).status).toBe(200);
        expect((await c.get('/api/reports/summary')).status).toBe(200);

        const write = await c.post('/api/sales', { modelNumber: item.modelNumber, name: item.name, quantity: 1, price: 100 });
        expect(write.status).toBe(402);
        expect(write.body.type).toBe('SUBSCRIPTION_EXPIRED');
        expect((await c.post('/api/items', { modelNumber: 'NEW-1', name: 'جديد', price: 10, costPrice: 5, customer: 'م' })).status).toBe(402);
    });
});

describe('٢) ترقيم فواتير البيع', () => {
    test('أرقام مسلسلة لكل شركة على حدة', async () => {
        const a = api(await tenant());
        const itemA = await makeItem(a);
        for (let i = 0; i < 3; i += 1) {
            const r = await a.post('/api/sales', { modelNumber: itemA.modelNumber, name: itemA.name, quantity: 1, price: 100 });
            expect(r.status).toBe(201);
            expect(r.body.data.invoiceNumber).toBe(i + 1);
        }
        const b = api(await tenant());
        const itemB = await makeItem(b, { modelNumber: 'AUD-B' });
        const rb = await b.post('/api/sales', { modelNumber: itemB.modelNumber, name: itemB.name, quantity: 1, price: 100 });
        expect(rb.body.data.invoiceNumber).toBe(1);
    });

    test('بيع متزامن (5 طلبات) → 5 أرقام مختلفة ومفيش تكرار', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 50 });
        const results = await Promise.all(
            Array.from({ length: 5 }, () => c.post('/api/sales', { modelNumber: item.modelNumber, name: item.name, quantity: 1, price: 100 }))
        );
        const ok = results.filter((r) => r.status === 201);
        expect(ok.length).toBe(5);
        const numbers = ok.map((r) => r.body.data.invoiceNumber).sort((x, y) => x - y);
        expect(numbers).toEqual([1, 2, 3, 4, 5]);
        expect(new Set(numbers).size).toBe(5);
        expect((await Item.findById(item._id)).quantity).toBe(45);
    });

    test('ترقيم الفواتير القديمة بالترتيب الزمني ومرة واحدة بس', async () => {
        const c = api(await tenant());
        const item = await makeItem(c);
        for (let i = 0; i < 3; i += 1) {
            await c.post('/api/sales', { modelNumber: item.modelNumber, name: item.name, quantity: 1, price: 100 });
        }
        const ids = (await SaleInvoice.find({}).sort({ createdAt: 1 }).select('_id').lean()).map((d) => d._id);
        // الفواتير القديمة: مفيش رقم ومفيش عدّاد
        await SaleInvoice.updateMany({}, { $unset: { invoiceNumber: '' } });
        await Counter.deleteMany({});

        const back = await c.post('/api/sales/backfill-numbers', {});
        expect(back.status).toBe(200);
        expect(back.body.data.numbered).toBe(3);
        const after = await SaleInvoice.find({}).sort({ createdAt: 1 }).select('invoiceNumber').lean();
        expect(after.map((d) => d.invoiceNumber)).toEqual([1, 2, 3]);

        const again = await c.post('/api/sales/backfill-numbers', {});
        expect(again.body.data.numbered).toBe(0);
        // الفاتورة الجديدة بتكمل من بعد آخر رقم
        const next = await c.post('/api/sales', { modelNumber: item.modelNumber, name: item.name, quantity: 1, price: 100 });
        expect(next.body.data.invoiceNumber).toBe(4);
        expect(ids.length).toBe(3);
    });
});

describe('١) تعارض الكتابة: إعادة المحاولة والرسالة العربية', () => {
    test('تعارض مرة واحدة → الطلب بينجح من غير ما يشوف المستخدم خطأ', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 10 });
        const conflict = Object.assign(new Error('WriteConflict error: this operation conflicted with another operation'), { code: 112 });
        const spy = jest.spyOn(SaleInvoice, 'create').mockRejectedValueOnce(conflict);

        const res = await c.post('/api/sales', { modelNumber: item.modelNumber, name: item.name, quantity: 2, price: 100 });
        expect(res.status).toBe(201);
        expect(res.body.data.quantity).toBe(2);
        expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
        // الكمية اتخصمت مرة واحدة بس (المعاملة الأولى اتلغت)
        expect((await Item.findById(item._id)).quantity).toBe(8);
    });

    test('تعارض مستمر → 503 برسالة «السيرفر مشغول» مش 500 إنجليزي', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 10 });
        const conflict = Object.assign(new Error('WriteConflict error: this operation conflicted with another operation'), { code: 112 });
        jest.spyOn(SaleInvoice, 'create').mockRejectedValue(conflict);

        const res = await c.post('/api/sales', { modelNumber: item.modelNumber, name: item.name, quantity: 2, price: 100 });
        expect(res.status).toBe(503);
        expect(res.body.message).toBe('السيرفر مشغول، جرّب تاني.');
        expect((await Item.findById(item._id)).quantity).toBe(10);
    });
});

describe('٣) عمولة المندوب على الصافي بعد المرتجع', () => {
    test('العمولة والمتبقي بيتحسبوا بعد المرتجع ومطابقين لرصيد العميل', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 20, price: 500 });
        const rep = await c.post('/api/representatives', { name: 'مندوب', commissionRate: 10 });
        expect(rep.status).toBe(201);
        const client = await c.post('/api/clients', { name: 'عميل' });
        expect(client.status).toBe(201);

        const sale = await c.post('/api/sales', {
            modelNumber: item.modelNumber, name: item.name, quantity: 2, price: 500,
            representativeId: rep.body.data._id, clientId: client.body.data._id,
        });
        expect(sale.status).toBe(201);
        expect(sale.body.data.total).toBe(1000);

        const ret = await c.post('/api/returns', { saleInvoiceId: sale.body.data._id, quantity: 1, reason: 'عيب' });
        expect(ret.status).toBe(201);

        const report = await c.get(`/api/representatives/${rep.body.data._id}/commission-report`);
        expect(report.status).toBe(200);
        const s = report.body.data.summary;
        expect(s.totalSales).toBe(1000);
        expect(s.totalNetSales).toBe(500);
        expect(s.totalCommission).toBe(50);
        expect(s.totalRemaining).toBe(500);

        const clientDoc = await Client.findById(client.body.data._id).lean();
        expect(clientDoc.balance).toBe(500);
        expect(s.totalRemaining).toBe(clientDoc.balance);
    });
});

describe('٦) منع تكرار رقم الموديل', () => {
    test('إضافة صنف بنفس الموديل → 409 برسالة عربية', async () => {
        const c = api(await tenant());
        await makeItem(c, { modelNumber: 'DUP-1', name: 'الأول' });
        const dup = await c.post('/api/items', { modelNumber: 'DUP-1', name: 'التاني', price: 10, costPrice: 5, customer: 'م' });
        expect(dup.status).toBe(409);
        expect(dup.body.message).toContain('نفس رقم الموديل');
        expect(dup.body.message).toContain('الأول');
        expect(await Item.countDocuments({ modelNumber: 'DUP-1' })).toBe(1);
    });

    test('تعديل صنف لموديل موجود → 409', async () => {
        const c = api(await tenant());
        await makeItem(c, { modelNumber: 'DUP-A', name: 'أ' });
        const b = await makeItem(c, { modelNumber: 'DUP-B', name: 'ب' });
        const upd = await c.put(`/api/items/${b._id}`, { modelNumber: 'DUP-A' });
        expect(upd.status).toBe(409);
        expect((await Item.findById(b._id)).modelNumber).toBe('DUP-B');
    });

    test('تقرير التكرارات بيرجع الموديلات المكررة بأسمائها', async () => {
        const t = await tenant();
        const c = api(t);
        // نضيف التكرار مباشرة في الموديل عشان الحارس على الـAPI بيمنعه
        await Item.create({ customerId: t.customerId, modelNumber: 'OLD-DUP', name: 'صنف قديم', price: 10, costPrice: 5 });
        await Item.create({ customerId: t.customerId, modelNumber: 'OLD-DUP', name: 'نفس الموديل', price: 20, costPrice: 8 });
        await makeItem(c, { modelNumber: 'UNIQUE-1', name: 'مش مكرر' });

        const r = await c.get('/api/items/duplicate-models');
        expect(r.status).toBe(200);
        expect(r.body.data).toHaveLength(1);
        expect(r.body.data[0].modelNumber).toBe('OLD-DUP');
        expect(r.body.data[0].count).toBe(2);
        expect(r.body.data[0].items.map((i) => i.name).sort()).toEqual(['صنف قديم', 'نفس الموديل'].sort());
    });

    test('تفعيل الفهرس الفريد: بيرفض لو فيه تكرار، وبينجح بعد ما الداتا تتنضف', async () => {
        const t = await tenant();
        const c = api(t);
        const a = await Item.create({ customerId: t.customerId, modelNumber: 'IDX-DUP', name: 'أ', price: 10, costPrice: 5 });
        await Item.create({ customerId: t.customerId, modelNumber: 'IDX-DUP', name: 'ب', price: 10, costPrice: 5 });

        const blocked = await c.post('/api/items/enable-model-unique-index', {});
        expect(blocked.status).toBe(409);
        expect(blocked.body.data[0].modelNumber).toBe('IDX-DUP');
        let idx = await Item.collection.indexes();
        expect(idx.some((ix) => ix.name === 'uniq_customer_modelNumber')).toBe(false);

        // بعد إصلاح التكرار يدويًا (بدون ما الكود يلمس داتا)
        await Item.deleteOne({ _id: a._id });
        const ok = await c.post('/api/items/enable-model-unique-index', {});
        expect(ok.status).toBe(200);
        idx = await Item.collection.indexes();
        expect(idx.some((ix) => ix.name === 'uniq_customer_modelNumber')).toBe(true);

        // التكرار بعد كده مرفوض على مستوى الداتابيز
        await expect(
            Item.create({ customerId: t.customerId, modelNumber: 'IDX-DUP', name: 'ج', price: 10, costPrice: 5 })
        ).rejects.toThrow();
    });

    test('نفس الموديل في شركة تانية مسموح', async () => {
        const a = api(await tenant());
        await makeItem(a, { modelNumber: 'SHARED-1', name: 'أ' });
        const b = api(await tenant());
        const r = await b.post('/api/items', { modelNumber: 'SHARED-1', name: 'ب', price: 10, costPrice: 5, customer: 'م' });
        expect(r.status).toBe(201);
    });
});

describe('٧) رسالة الحماية عند خطأ مؤقت في قاعدة البيانات', () => {
    test('خطأ مؤقت في قراءة المستخدم → 503 برسالة عربية مش 401', async () => {
        const c = api(await tenant());
        jest.spyOn(User, 'findById').mockImplementation(() => {
            throw new Error('connection timed out');
        });
        const busy = await c.get('/api/items');
        expect(busy.status).toBe(503);
        expect(busy.body.message).toContain('السيرفر مشغول');
        expect(busy.body.type).toBe('SERVER_BUSY');

        jest.restoreAllMocks();
        // أول ما الداتابيز ترجع، نفس التوكن يشتغل عادي من غير ما المستخدم يطلع من الحساب
        const ok = await c.get('/api/items');
        expect(ok.status).toBe(200);
    });

    test('توكن غلط أو تالف → 401', async () => {
        const bad = await request(app).get('/api/items').set('Authorization', 'Bearer not-a-real-token');
        expect(bad.status).toBe(401);
        expect(bad.body.message).toContain('انتهت الجلسة');

        const none = await request(app).get('/api/items');
        expect(none.status).toBe(401);
    });
});
