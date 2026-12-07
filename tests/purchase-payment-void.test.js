const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const TreasuryEntry = require('../models/TreasuryEntry');

beforeAll(async () => await dbHandler.connectReplSet(), 120000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant() {
    seq += 1;
    const username = `ppv${seq}`;
    await request(app).post('/api/auth/register').send({
        username,
        password: 'password123',
        companyName: 'Purchase Void Co',
        email: `ppv${seq}${Date.now()}@test.com`,
    });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    const token = login.body.data.token;
    return {
        get: (u) => request(app).get(u).set('Authorization', `Bearer ${token}`),
        post: (u, b) => request(app).post(u).set('Authorization', `Bearer ${token}`).send(b),
    };
}

test('دفعة فاتورة مشتريات: بتتسجل في الخزينة، سجل الدفعات بيفتح، وإلغاؤها بيرجّع الكاش ويلغي الحركة', async () => {
    const c = await tenant();

    const acc = await c.post('/api/treasury/accounts', { name: 'الخزينة الرئيسية', type: 'cash', openingBalance: 500 });
    expect(acc.status).toBe(201);
    const accountId = acc.body.data._id;

    const sup = await c.post('/api/suppliers', { name: 'مورد اختبار', phone: '01000000002' });
    expect(sup.status).toBe(201);

    const item = await c.post('/api/items', {
        modelNumber: 'PV-1',
        name: 'صنف مشتريات',
        customer: 'مورد اختبار',
        quantity: 5,
        price: 100,
        costPrice: 50,
    });
    expect(item.status).toBe(201);

    const inv = await c.post('/api/purchase-invoices', {
        supplierId: sup.body.data._id,
        items: [{ itemId: item.body.data._id, qty: 2, unitCost: 50 }],
    });
    expect(inv.status).toBe(201);
    const invoiceId = inv.body.data._id;

    const pay = await c.post(`/api/purchase-invoices/${invoiceId}/payments`, { amount: 60, accountId });
    expect(pay.status).toBe(201);
    const paymentId = pay.body.data.payment._id;

    const balAfterPay = (await c.get('/api/treasury/accounts')).body.data.find((a) => a._id === accountId).balance;
    expect(balAfterPay).toBe(440);

    // سجل الدفعات لازم يفتح عادي (كان بيرجع 500)
    const log = await c.get(`/api/purchase-invoices/${invoiceId}/payments`);
    expect(log.status).toBe(200);
    expect(log.body.data.length).toBe(1);
    expect(log.body.data[0]._id).toBe(paymentId);

    // إلغاء الدفعة: الكاش يرجع والحركة تبقى ملغية
    const voided = await c.post(`/api/purchase-invoices/${invoiceId}/payments/${paymentId}/void`, {});
    expect(voided.status).toBe(200);

    const balAfterVoid = (await c.get('/api/treasury/accounts')).body.data.find((a) => a._id === accountId).balance;
    expect(balAfterVoid).toBe(500);

    const entries = await TreasuryEntry.find({ referenceType: 'purchase_invoice_payment' }).lean();
    expect(entries.length).toBe(1);
    expect(entries[0].status).toBe('voided');
    expect(String(entries[0].voidReason)).toContain('إلغاء دفعة مشتريات');
}, 60000);

test('إلغاء فاتورة مشتريات بيلغي حركة الخزينة بتاعة دفعتها والكاش يرجع', async () => {
    const c = await tenant();

    const acc = await c.post('/api/treasury/accounts', { name: 'الخزينة الرئيسية', type: 'cash', openingBalance: 500 });
    expect(acc.status).toBe(201);
    const accountId = acc.body.data._id;

    const sup = await c.post('/api/suppliers', { name: 'مورد اختبار', phone: '01000000003' });
    expect(sup.status).toBe(201);

    const item = await c.post('/api/items', {
        modelNumber: 'PV-2',
        name: 'صنف مشتريات ٢',
        customer: 'مورد اختبار',
        quantity: 5,
        price: 100,
        costPrice: 50,
    });
    expect(item.status).toBe(201);

    const inv = await c.post('/api/purchase-invoices', {
        supplierId: sup.body.data._id,
        items: [{ itemId: item.body.data._id, qty: 2, unitCost: 50 }],
    });
    expect(inv.status).toBe(201);
    const invoiceId = inv.body.data._id;

    const pay = await c.post(`/api/purchase-invoices/${invoiceId}/payments`, { amount: 60, accountId });
    expect(pay.status).toBe(201);

    let bal = (await c.get('/api/treasury/accounts')).body.data.find((a) => a._id === accountId).balance;
    expect(bal).toBe(440);

    // إلغاء الفاتورة: الكاش يرجع والحركة تبقى ملغية
    const cancelled = await c.post(`/api/purchase-invoices/${invoiceId}/cancel`, {});
    expect(cancelled.status).toBe(200);

    bal = (await c.get('/api/treasury/accounts')).body.data.find((a) => a._id === accountId).balance;
    expect(bal).toBe(500);

    const entries = await TreasuryEntry.find({ referenceType: 'purchase_invoice_payment' }).lean();
    expect(entries.length).toBe(1);
    expect(entries[0].status).toBe('voided');
    expect(String(entries[0].voidReason)).toContain('إلغاء فاتورة مشتريات');
}, 60000);
