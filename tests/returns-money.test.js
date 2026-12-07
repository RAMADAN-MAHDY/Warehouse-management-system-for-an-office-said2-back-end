const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');

beforeAll(async () => await dbHandler.connect(), 60000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

// ─── Helpers ──────────────────────────────────────────────────────────────────

let userSeq = 0;

async function authToken() {
    userSeq += 1;
    const username = `returntest${userSeq}`;
    await request(app)
        .post('/api/auth/register')
        .send({ email: `${Math.random().toString(36).slice(2)}@test.com`, username, password: 'password123', companyName: 'Returns Test Co' });
    const res = await request(app)
        .post('/api/auth/login')
        .send({ username, password: 'password123' });
    return res.body.data.token;
}

async function cashAccount(token) {
    const res = await request(app)
        .post('/api/treasury/accounts')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'الخزينة الرئيسية', type: 'cash', openingBalance: 0 });
    expect(res.statusCode).toBe(201);
    return res.body.data._id;
}

async function createItem(token, overrides = {}) {
    const res = await request(app)
        .post('/api/items')
        .set('Authorization', `Bearer ${token}`)
        .send({
            modelNumber: 'ITEM-001',
            name: 'Test Product',
            customer: 'Test Customer',
            quantity: 100,
            price: 200,
            costPrice: 100,
            ...overrides,
        });
    expect(res.statusCode).toBe(201);
    return res.body.data;
}

async function createClient(token, overrides = {}) {
    const res = await request(app)
        .post('/api/clients')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Ahmed Client', phone: '01000000001', ...overrides });
    expect(res.statusCode).toBe(201);
    return res.body.data;
}

async function createGroupSale(token, items, extra = {}) {
    const res = await request(app)
        .post('/api/sales/group')
        .set('Authorization', `Bearer ${token}`)
        .send({ items, ...extra });
    return res;
}

async function clientBalance(token, clientId) {
    const res = await request(app)
        .get(`/api/clients/${clientId}/balance`)
        .set('Authorization', `Bearer ${token}`);
    expect(res.statusCode).toBe(200);
    return res.body.data.balance;
}

async function summary(token) {
    const res = await request(app)
        .get('/api/reports/summary')
        .set('Authorization', `Bearer ${token}`);
    expect(res.statusCode).toBe(200);
    return res.body.data;
}

// ─── ١) المرتجع يخصم من الفاتورة ومن رصيد العميل ───────────────────────────

describe('المرتجعات — خصم من الفاتورة ورصيد العميل', () => {
    test('مرتجع على فاتورة مدفوعة جزئياً: صافي الفاتورة والرصيد يتنقصوا بقيمة المرتجع', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'SPK-1', name: 'سماعة', price: 390, costPrice: 250 });
        const client = await createClient(token);

        // فاتورة ٤ قطع × ٣٩٠ = ١٥٦٠، مدفوع ١٠٠٠
        const created = await createGroupSale(
            token,
            [{ modelNumber: 'SPK-1', name: 'سماعة', quantity: 4, price: 390 }],
            { clientId: client._id, paidAmount: 1000, accountId: await cashAccount(token) }
        );
        expect(created.statusCode).toBe(201);
        const line = created.body.data[0];
        expect(line.total).toBe(1560);

        let balance = await clientBalance(token, client._id);
        expect(balance.totalRemaining).toBe(560);

        // إرجاع قطعة واحدة = ٣٩٠
        const ret = await request(app)
            .post('/api/returns')
            .set('Authorization', `Bearer ${token}`)
            .send({ saleInvoiceId: line._id, quantity: 1, reason: 'عيب صناعة' });
        expect(ret.statusCode).toBe(201);

        // الفاتورة بعد المرتجع
        const list = await request(app)
            .get('/api/sales')
            .set('Authorization', `Bearer ${token}`);
        const updated = list.body.data.find((s) => s._id === line._id);
        expect(updated.returnedQuantity).toBe(1);
        expect(updated.returnedAmount).toBe(390);
        expect(updated.netTotal).toBe(1170);
        expect(updated.remainingAmount).toBe(170); // 1560 - 1000 - 390

        // رصيد العميل يتنقص بقيمة المرتجع
        balance = await clientBalance(token, client._id);
        expect(balance.totalReturns).toBe(390);
        expect(balance.netInvoiced).toBe(1170);
        expect(balance.totalRemaining).toBe(170);
    });

    test('مرتجع أكبر من المدفوع: العميل يبقى ليه رصيد (credit) بالسالب', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'SPK-2', name: 'سماعة', price: 390, costPrice: 250 });
        const client = await createClient(token);

        const created = await createGroupSale(
            token,
            [{ modelNumber: 'SPK-2', name: 'سماعة', quantity: 2, price: 390 }],
            { clientId: client._id, paidAmount: 700, accountId: await cashAccount(token) }
        );
        const line = created.body.data[0];

        await request(app)
            .post('/api/returns')
            .set('Authorization', `Bearer ${token}`)
            .send({ saleInvoiceId: line._id, quantity: 1, reason: 'مرتجع' });

        const clientDoc = await request(app)
            .get(`/api/clients/${client._id}`)
            .set('Authorization', `Bearer ${token}`);
        // 780 - 700 - 390 = -310 (رصيد لصالح العميل)
        expect(clientDoc.body.data.balance).toBe(-310);
    });

    test('حذف المرتجع يرجّع الفاتورة والرصيد زي الأول', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'SPK-3', name: 'سماعة', price: 390, costPrice: 250 });
        const client = await createClient(token);

        const created = await createGroupSale(
            token,
            [{ modelNumber: 'SPK-3', name: 'سماعة', quantity: 2, price: 390 }],
            { clientId: client._id, paidAmount: 100, accountId: await cashAccount(token) }
        );
        const line = created.body.data[0];

        const ret = await request(app)
            .post('/api/returns')
            .set('Authorization', `Bearer ${token}`)
            .send({ saleInvoiceId: line._id, quantity: 1, reason: 'مرتجع' });
        expect(ret.statusCode).toBe(201);

        const del = await request(app)
            .delete(`/api/returns/${ret.body.data._id}`)
            .set('Authorization', `Bearer ${token}`);
        expect(del.statusCode).toBe(200);

        const list = await request(app)
            .get('/api/sales')
            .set('Authorization', `Bearer ${token}`);
        const updated = list.body.data.find((s) => s._id === line._id);
        expect(updated.returnedQuantity).toBe(0);
        expect(updated.returnedAmount).toBe(0);
        expect(updated.remainingAmount).toBe(680); // 780 - 100

        const balance = await clientBalance(token, client._id);
        expect(balance.totalRemaining).toBe(680);
    });

    test('ما ينفعش إرجاع كمية أكبر من المباع برسالة عربي', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'SPK-4', name: 'سماعة', price: 100, costPrice: 50 });
        const client = await createClient(token);

        const created = await createGroupSale(
            token,
            [{ modelNumber: 'SPK-4', name: 'سماعة', quantity: 1, price: 100 }],
            { clientId: client._id, paidAmount: 0 }
        );
        const line = created.body.data[0];

        const ret = await request(app)
            .post('/api/returns')
            .set('Authorization', `Bearer ${token}`)
            .send({ saleInvoiceId: line._id, quantity: 2 });
        expect(ret.statusCode).toBe(400);
        expect(ret.body.message).toMatch(/لا يمكن إرجاع/);
    });
});

// ─── ٢) عدد الفواتير وحالتها على مستوى الفاتورة ─────────────────────────────

describe('لوحة التحكم — العدّ على مستوى الفاتورة', () => {
    test('فاتورة بـ٣ أصناف تتحسب فاتورة واحدة، والمدفوعة بالكامل مش "معلقة"', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'A-1', name: 'صنف A', price: 33.33, costPrice: 10 });
        await createItem(token, { modelNumber: 'B-1', name: 'صنف B', price: 100, costPrice: 40 });
        await createItem(token, { modelNumber: 'C-1', name: 'صنف C', price: 50, costPrice: 20 });
        const client = await createClient(token);

        // فاتورة واحدة بـ٣ أصناف مدفوعة بالكامل
        const g = await createGroupSale(
            token,
            [
                { modelNumber: 'A-1', name: 'صنف A', quantity: 2, price: 33.33 },
                { modelNumber: 'B-1', name: 'صنف B', quantity: 1, price: 100 },
                { modelNumber: 'C-1', name: 'صنف C', quantity: 1, price: 50 },
            ],
            { clientId: client._id, paidAmount: 216.66, accountId: await cashAccount(token) }
        );
        expect(g.statusCode).toBe(201);

        // فاتورة تانية صنف واحد غير مدفوعة
        const s = await createGroupSale(
            token,
            [{ modelNumber: 'B-1', name: 'صنف B', quantity: 1, price: 100 }],
            { clientId: client._id, paidAmount: 0 }
        );
        expect(s.statusCode).toBe(201);

        const data = await summary(token);
        expect(data.financials.salesCount).toBe(2); // مش ٤ سطور
        expect(data.financials.unpaidInvoicesCount).toBe(1);
        expect(data.financials.partiallyPaidCount).toBe(0);
    });

    test('ملخص الأيام يعدّ الفواتير مش السطور', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'D-1', name: 'صنف D', price: 10, costPrice: 5 });
        await createItem(token, { modelNumber: 'E-1', name: 'صنف E', price: 20, costPrice: 8 });

        await createGroupSale(token, [
            { modelNumber: 'D-1', name: 'صنف D', quantity: 1, price: 10 },
            { modelNumber: 'E-1', name: 'صنف E', quantity: 1, price: 20 },
        ]);

        const res = await request(app)
            .get('/api/reports/daily?days=2')
            .set('Authorization', `Bearer ${token}`);
        expect(res.statusCode).toBe(200);
        const today = res.body.data[res.body.data.length - 1];
        expect(today.count).toBe(1);
    });
});

// ─── ٣) الكسور العشرية وتوزيع الدفعة ───────────────────────────────────────

describe('الكسور العشرية وتوزيع الدفعات', () => {
    test('سعر 33.33 × 2 = 66.66 بالظبط، والمتبقي رقم نظيف', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'F-1', name: 'صنف F', price: 33.33, costPrice: 10 });
        const client = await createClient(token);

        const accountId = await cashAccount(token);
        const created = await createGroupSale(
            token,
            [{ modelNumber: 'F-1', name: 'صنف F', quantity: 2, price: 33.33 }],
            { clientId: client._id, paidAmount: 10, accountId }
        );
        const line = created.body.data[0];
        expect(line.total).toBe(66.66);
        expect(created.body.totals.remainingDebt).toBe(56.66);

        const list = await request(app)
            .get('/api/sales')
            .set('Authorization', `Bearer ${token}`);
        const updated = list.body.data.find((s) => s._id === line._id);
        expect(updated.remainingAmount).toBe(56.66);

        // دفع المتبقي بالقرش بالظبط (56.66) لازم يعدي
        const pay = await request(app)
            .post(`/api/sales/${line._id}/payment`)
            .set('Authorization', `Bearer ${token}`)
            .send({ amount: 56.66, accountId });
        expect(pay.statusCode).toBe(200);
        expect(pay.body.data.paidAmount).toBe(66.66);
        expect(pay.body.data.paymentStatus).toBe('paid');

        const balance = await clientBalance(token, client._id);
        expect(balance.totalRemaining).toBe(0);
    });

    test('دفعة على فاتورة بصنفين تتوزع على السطور بنسبة قيمة كل سطر', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'G-1', name: 'صنف G', price: 100, costPrice: 40 });
        await createItem(token, { modelNumber: 'H-1', name: 'صنف H', price: 200, costPrice: 80 });

        const created = await createGroupSale(token, [
            { modelNumber: 'G-1', name: 'صنف G', quantity: 1, price: 100 },
            { modelNumber: 'H-1', name: 'صنف H', quantity: 1, price: 200 },
        ]);
        expect(created.statusCode).toBe(201);
        const [first, second] = created.body.data;

        // دفع ١٠٠ على فاتورة ٣٠٠: ٣٣.٣٣ للأول و٦٦.٦٧ للتاني
        const accountId = await cashAccount(token);
        const pay = await request(app)
            .post(`/api/sales/group/${created.body.invoiceGroupId}/payment`)
            .set('Authorization', `Bearer ${token}`)
            .send({ amount: 100, accountId });
        expect(pay.statusCode).toBe(200);

        const group = await request(app)
            .get(`/api/sales/group/${created.body.invoiceGroupId}`)
            .set('Authorization', `Bearer ${token}`);
        const lines = group.body.data;
        const l1 = lines.find((l) => l._id === first._id);
        const l2 = lines.find((l) => l._id === second._id);
        expect(l1.paidAmount).toBeGreaterThan(0);
        expect(l2.paidAmount).toBeGreaterThan(0);
        expect(l1.paidAmount + l2.paidAmount).toBe(100);
        expect(group.body.totals.remainingDebt).toBe(200);
    });

    test('الدفعة المقدمة عند إنشاء الفاتورة تتوزع بنسبة السطور كمان', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'I-1', name: 'صنف I', price: 100, costPrice: 40 });
        await createItem(token, { modelNumber: 'J-1', name: 'صنف J', price: 100, costPrice: 40 });

        const created = await createGroupSale(
            token,
            [
                { modelNumber: 'I-1', name: 'صنف I', quantity: 1, price: 100 },
                { modelNumber: 'J-1', name: 'صنف J', quantity: 1, price: 100 },
            ],
            { paidAmount: 100, accountId: await cashAccount(token) }
        );
        const [first, second] = created.body.data;
        expect(first.paidAmount).toBe(50);
        expect(second.paidAmount).toBe(50);
        expect(first.paymentStatus).toBe('partial');
        expect(second.paymentStatus).toBe('partial');
    });
});

// ─── ٤) رسائل الخطأ عربي ───────────────────────────────────────────────────

describe('رسائل الخطأ بالعربي', () => {
    test('أخطاء التحقق على السطور تظهر عربي مع رقم السطر', async () => {
        const token = await authToken();
        const res = await createGroupSale(token, [
            { modelNumber: 'X-1', name: 'صنف', quantity: 1, price: 10 },
            { modelNumber: 'X-2', name: 'صنف', quantity: 1, price: -5 },
        ]);
        expect(res.statusCode).toBe(400);
        expect(res.body.message).toMatch(/السطر 2/);
        expect(res.body.message).toMatch(/السعر/);
        expect(res.body.message).not.toMatch(/must be/);
    });

    test('اسم أطول من المسموح بيرجع رسالة عربي مفهومة', async () => {
        const token = await authToken();
        const res = await createGroupSale(token, [
            { modelNumber: 'X-3', name: 'ا'.repeat(250), quantity: 1, price: 10 },
        ]);
        expect(res.statusCode).toBe(400);
        expect(res.body.message).not.toMatch(/less than or equal/);
        expect(res.body.message).toMatch(/200/);
    });

    test('دفعة أكبر من المتبقي بترجع المتبقي بالعربي', async () => {
        const token = await authToken();
        await createItem(token, { modelNumber: 'K-1', name: 'صنف K', price: 100, costPrice: 40 });
        const created = await createGroupSale(token, [
            { modelNumber: 'K-1', name: 'صنف K', quantity: 1, price: 100 },
        ]);
        const line = created.body.data[0];

        const accountId = await cashAccount(token);
        const pay = await request(app)
            .post(`/api/sales/${line._id}/payment`)
            .set('Authorization', `Bearer ${token}`)
            .send({ amount: 150, accountId });
        expect(pay.statusCode).toBe(400);
        expect(pay.body.message).toMatch(/أكبر من المتبقي/);
        expect(pay.body.message).toMatch(/100\.00/);
    });
});
