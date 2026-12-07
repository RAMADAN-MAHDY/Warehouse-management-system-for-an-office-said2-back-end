const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const mongoose = require('mongoose');
const Item = require('../models/Item');
const Supplier = require('../models/Supplier');
const StockMovement = require('../models/StockMovement');
const Return = require('../models/Return');
const SaleInvoice = require('../models/SaleInvoice');

beforeAll(async () => await dbHandler.connectReplSet(), 120000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant() {
    seq += 1;
    const username = `integ${seq}`;
    await request(app).post('/api/auth/register').send({
        username, password: 'password123', companyName: 'Integrity Co', email: `integ${seq}${Date.now()}@test.com`,
    });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    return { token: login.body.data.token };
}
const api = (t) => ({
    get: (u) => request(app).get(u).set('Authorization', `Bearer ${t.token}`),
    post: (u, b) => request(app).post(u).set('Authorization', `Bearer ${t.token}`).send(b),
    put: (u, b) => request(app).put(u).set('Authorization', `Bearer ${t.token}`).send(b),
    del: (u) => request(app).delete(u).set('Authorization', `Bearer ${t.token}`),
});

async function makeItem(c, over = {}) {
    const r = await c.post('/api/items', { modelNumber: 'M-1', name: 'صنف', quantity: 0, price: 20, costPrice: 0, customer: 'مصنع', ...over });
    if (r.status !== 201) throw new Error('item: ' + JSON.stringify(r.body));
    return r.body.data;
}
async function makeSupplier(c, name = 'مورد') {
    const r = await c.post('/api/suppliers', { name });
    expect(r.status).toBe(201);
    return r.body.data;
}
let cashSeq = 0;
async function makeCash(c) {
    cashSeq += 1;
    const r = await c.post('/api/treasury/accounts', { name: `كاش ${cashSeq}`, type: 'cash', openingBalance: 0 });
    expect(r.status).toBe(201);
    return r.body.data;
}
const itemNow = (id) => Item.findById(id).lean();
const supplierBalance = async (id) => (await Supplier.findById(id).lean()).balance;

describe('تعديل فاتورة شراء يعدّل المخزون والتكلفة', () => {
    test('زيادة الكمية من 10 إلى 20 بنفس التكلفة', async () => {
        const c = api(await tenant());
        const item = await makeItem(c);
        const sup = await makeSupplier(c);
        const inv = await c.post('/api/purchase-invoices', { supplierId: sup._id, items: [{ itemId: item._id, qty: 10, unitCost: 5 }] });
        expect(inv.status).toBe(201);
        expect((await itemNow(item._id)).quantity).toBe(10);

        const upd = await c.put(`/api/purchase-invoices/${inv.body.data._id}`, { items: [{ itemId: item._id, qty: 20, unitCost: 5 }] });
        expect(upd.status).toBe(200);
        const after = await itemNow(item._id);
        expect(after.quantity).toBe(20);
        expect(after.costPrice).toBeCloseTo(5, 6);
        expect(await supplierBalance(sup._id)).toBeCloseTo(100, 6);
        const mv = await StockMovement.find({ itemId: item._id }).sort({ createdAt: 1 }).lean();
        expect(mv).toHaveLength(2);
        expect(mv[1]).toMatchObject({ direction: 'IN', qty: 10, reason: 'PURCHASE_EDIT' });
    });

    test('تغيير سعر الوحدة يغيّر متوسط التكلفة', async () => {
        const c = api(await tenant());
        const item = await makeItem(c);
        const sup = await makeSupplier(c);
        const inv = await c.post('/api/purchase-invoices', { supplierId: sup._id, items: [{ itemId: item._id, qty: 10, unitCost: 5 }] });
        const upd = await c.put(`/api/purchase-invoices/${inv.body.data._id}`, { items: [{ itemId: item._id, qty: 10, unitCost: 8 }] });
        expect(upd.status).toBe(200);
        const after = await itemNow(item._id);
        expect(after.quantity).toBe(10);
        expect(after.costPrice).toBeCloseTo(8, 6);
        expect(await supplierBalance(sup._id)).toBeCloseTo(80, 6);
    });

    test('تقليل الكمية بعد بيع جزء: يترفض كله لو المخزون هيبقى سالب ومفيش حاجة تتغير', async () => {
        const c = api(await tenant());
        const item = await makeItem(c);
        const sup = await makeSupplier(c);
        const inv = await c.post('/api/purchase-invoices', { supplierId: sup._id, items: [{ itemId: item._id, qty: 10, unitCost: 5 }] });
        const sale = await c.post('/api/sales', { modelNumber: 'M-1', name: 'صنف', quantity: 8, price: 20, total: 160, paidAmount: 160, accountId: (await makeCash(c))._id });
        expect(sale.status).toBe(201);
        const movementsBefore = await StockMovement.countDocuments();

        const upd = await c.put(`/api/purchase-invoices/${inv.body.data._id}`, { items: [{ itemId: item._id, qty: 5, unitCost: 5 }] });
        expect(upd.status).toBe(409);
        expect(upd.body.message).toMatch(/مخزون/);
        expect((await itemNow(item._id)).quantity).toBe(2);
        expect(await supplierBalance(sup._id)).toBeCloseTo(50, 6);
        expect(await StockMovement.countDocuments()).toBe(movementsBefore);
        const invAfter = await c.get(`/api/purchase-invoices/${inv.body.data._id}`);
        expect(invAfter.body.data.items[0].qty).toBe(10);
    });

    test('تغيير الصنف في سطر الفاتورة ينقل المخزون من صنف لصنف', async () => {
        const c = api(await tenant());
        const a = await makeItem(c, { modelNumber: 'A' });
        const b = await makeItem(c, { modelNumber: 'B' });
        const sup = await makeSupplier(c);
        const inv = await c.post('/api/purchase-invoices', { supplierId: sup._id, items: [{ itemId: a._id, qty: 10, unitCost: 5 }] });
        const upd = await c.put(`/api/purchase-invoices/${inv.body.data._id}`, { items: [{ itemId: b._id, qty: 10, unitCost: 6 }] });
        expect(upd.status).toBe(200);
        expect((await itemNow(a._id)).quantity).toBe(0);
        const bAfter = await itemNow(b._id);
        expect(bAfter.quantity).toBe(10);
        expect(bAfter.costPrice).toBeCloseTo(6, 6);
        expect(await supplierBalance(sup._id)).toBeCloseTo(60, 6);
    });

    test('تعديل الضريبة فقط (من غير أصناف) مايلمسش المخزون', async () => {
        const c = api(await tenant());
        const item = await makeItem(c);
        const sup = await makeSupplier(c);
        const inv = await c.post('/api/purchase-invoices', { supplierId: sup._id, items: [{ itemId: item._id, qty: 10, unitCost: 5 }] });
        const before = await StockMovement.countDocuments();
        const upd = await c.put(`/api/purchase-invoices/${inv.body.data._id}`, { tax: 7 });
        expect(upd.status).toBe(200);
        expect((await itemNow(item._id)).quantity).toBe(10);
        expect(await StockMovement.countDocuments()).toBe(before);
        expect(await supplierBalance(sup._id)).toBeCloseTo(57, 6);
    });

    test('تغيير المورد ينقل الدين من المورد القديم للجديد', async () => {
        const c = api(await tenant());
        const item = await makeItem(c);
        const s1 = await makeSupplier(c, 'قديم');
        const s2 = await makeSupplier(c, 'جديد');
        const inv = await c.post('/api/purchase-invoices', { supplierId: s1._id, items: [{ itemId: item._id, qty: 10, unitCost: 5 }] });
        const upd = await c.put(`/api/purchase-invoices/${inv.body.data._id}`, { supplierId: s2._id });
        expect(upd.status).toBe(200);
        expect(await supplierBalance(s1._id)).toBeCloseTo(0, 6);
        expect(await supplierBalance(s2._id)).toBeCloseTo(50, 6);
    });
});

describe('حذف فاتورة بيع عليها مرتجعات', () => {
    test('يترفض برسالة واضحة والمخزون والمرتجعات مايتغيروش', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 100, costPrice: 10 });
        const sale = await c.post('/api/sales', { modelNumber: 'M-1', name: 'صنف', quantity: 10, price: 20, total: 200, paidAmount: 0 });
        expect(sale.status).toBe(201);
        const saleId = sale.body.data._id;
        expect((await itemNow(item._id)).quantity).toBe(90);
        const ret = await c.post('/api/returns', { saleInvoiceId: saleId, quantity: 4, reason: 'عيب' });
        expect(ret.status).toBe(201);
        expect((await itemNow(item._id)).quantity).toBe(94);

        const del = await c.del(`/api/sales/${saleId}`);
        expect(del.status).toBe(409);
        expect(del.body.message).toMatch(/مرتجعات/);
        expect((await itemNow(item._id)).quantity).toBe(94);
        expect(await Return.countDocuments()).toBe(1);
        expect(await SaleInvoice.countDocuments()).toBe(1);

        // بعد حذف المرتجع، الحذف يشتغل ويرجّع المخزون مرة واحدة
        const retId = ret.body.data._id;
        const delRet = await c.del(`/api/returns/${retId}`);
        expect(delRet.status).toBe(200);
        expect((await itemNow(item._id)).quantity).toBe(90);
        const del2 = await c.del(`/api/sales/${saleId}`);
        expect(del2.status).toBe(200);
        expect((await itemNow(item._id)).quantity).toBe(100);
    });

    test('الحذف الجماعي بيتخطى الفواتير اللي عليها مرتجعات ويكمل الباقي', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 100, costPrice: 10 });
        const s1 = await c.post('/api/sales', { modelNumber: 'M-1', name: 'صنف', quantity: 10, price: 20, total: 200, paidAmount: 200, accountId: (await makeCash(c))._id });
        const s2 = await c.post('/api/sales', { modelNumber: 'M-1', name: 'صنف', quantity: 5, price: 20, total: 100, paidAmount: 100, accountId: (await makeCash(c))._id });
        await c.post('/api/returns', { saleInvoiceId: s1.body.data._id, quantity: 2 });
        // المخزون: 100-10-5+2 = 87
        expect((await itemNow(item._id)).quantity).toBe(87);
        const bulk = await c.post('/api/sales/bulk-delete', { ids: [s1.body.data._id, s2.body.data._id] });
        expect(bulk.status).toBe(200);
        expect(bulk.body.skipped).toHaveLength(1);
        expect(await SaleInvoice.countDocuments()).toBe(1);
        expect((await itemNow(item._id)).quantity).toBe(92); // رجع 5 بس
    });
});

describe('منع الحذف النهائي لصنف أو مورد عليه حركة', () => {
    test('صنف عليه فاتورة شراء: 409، وصنف فاضي: يتحذف', async () => {
        const c = api(await tenant());
        const used = await makeItem(c, { modelNumber: 'USED' });
        const empty = await makeItem(c, { modelNumber: 'EMPTY' });
        const sup = await makeSupplier(c);
        await c.post('/api/purchase-invoices', { supplierId: sup._id, items: [{ itemId: used._id, qty: 3, unitCost: 5 }] });
        const d1 = await c.del(`/api/items/${used._id}`);
        expect(d1.status).toBe(409);
        expect(d1.body.message).toMatch(/حركة/);
        expect(await Item.countDocuments({ _id: used._id })).toBe(1);
        const d2 = await c.del(`/api/items/${empty._id}`);
        expect(d2.status).toBe(200);
        expect(await Item.countDocuments({ _id: empty._id })).toBe(0);
    });

    test('صنف عليه فاتورة بيع: 409', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 10, costPrice: 1 });
        await c.post('/api/sales', { modelNumber: 'M-1', name: 'صنف', quantity: 1, price: 20, total: 20, paidAmount: 20, accountId: (await makeCash(c))._id });
        const d = await c.del(`/api/items/${item._id}`);
        expect(d.status).toBe(409);
        expect(await Item.countDocuments()).toBe(1);
    });

    test('مورد عليه فواتير: 409، ومورد فاضي: يتحذف', async () => {
        const c = api(await tenant());
        const item = await makeItem(c);
        const used = await makeSupplier(c, 'عليه فواتير');
        const empty = await makeSupplier(c, 'فاضي');
        await c.post('/api/purchase-invoices', { supplierId: used._id, items: [{ itemId: item._id, qty: 3, unitCost: 5 }] });
        const d1 = await c.del(`/api/suppliers/${used._id}`);
        expect(d1.status).toBe(409);
        expect(d1.body.message).toMatch(/فواتير/);
        expect(await Supplier.countDocuments({ _id: used._id })).toBe(1);
        const d2 = await c.del(`/api/suppliers/${empty._id}`);
        expect(d2.status).toBe(200);
        expect(await Supplier.countDocuments({ _id: empty._id })).toBe(0);
    });

    test('عزل الشركات: مش بتحذف صنف شركة تانية', async () => {
        const a = api(await tenant());
        const b = api(await tenant());
        const item = await makeItem(a);
        const r = await b.del(`/api/items/${item._id}`);
        expect(r.status).toBe(404);
        expect(await Item.countDocuments({ _id: item._id })).toBe(1);
    });
});

describe('أكواد الحالة', () => {
    test('كمية صفر في البيع: 400 مش 500', async () => {
        const c = api(await tenant());
        await makeItem(c, { quantity: 10, costPrice: 1 });
        const r = await c.post('/api/sales', { modelNumber: 'M-1', name: 'صنف', quantity: 0, price: 20, total: 0 });
        expect(r.status).toBe(400);
    });
    test('معرّف فاتورة غير صالح في المرتجعات: 400 مش 500', async () => {
        const c = api(await tenant());
        const r = await c.post('/api/returns', { saleInvoiceId: 'not-an-id', quantity: 1 });
        expect(r.status).toBe(400);
    });
});
