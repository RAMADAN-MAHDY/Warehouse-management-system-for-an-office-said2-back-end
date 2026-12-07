const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const Item = require('../models/Item');

beforeAll(async () => await dbHandler.connectReplSet(), 120000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant() {
    seq += 1;
    const username = `wq${seq}`;
    await request(app).post('/api/auth/register').send({ username, password: 'password123', companyName: 'WQ Co', email: `wq${seq}${Date.now()}@test.com` });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    const token = login.body.data.token;
    return {
        post: (u, b) => request(app).post(u).set('Authorization', `Bearer ${token}`).send(b),
        put: (u, b) => request(app).put(u).set('Authorization', `Bearer ${token}`).send(b),
    };
}
async function makeItem(c) {
    const r = await c.post('/api/items', { modelNumber: 'W-1', name: 'صنف', quantity: 10, price: 10.99, costPrice: 5, customer: 'مصنع' });
    expect(r.status).toBe(201);
    return r.body.data;
}
const sale = (qty) => ({ modelNumber: 'W-1', name: 'صنف', quantity: qty, price: 10.99 });
const bad = [0.5, 1.5, 'نص', 0, -1];

describe('whole-number quantity guard', () => {
    test.each(bad)('POST /api/sales rejects %p with 400', async (q) => {
        const c = await tenant(); await makeItem(c);
        const r = await c.post('/api/sales', sale(q));
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/الكمية/);
        expect((await Item.findOne({ modelNumber: 'W-1' })).quantity).toBe(10);
    });
    test.each([0.5, 1.5])('fractional %p gives the whole-number message', async (q) => {
        const c = await tenant(); await makeItem(c);
        const r = await c.post('/api/sales', sale(q));
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/عدد(اً|ا) صحيح/);
    });
    test('valid whole quantity passes', async () => {
        const c = await tenant(); await makeItem(c);
        const r = await c.post('/api/sales', sale(2));
        expect(r.status).toBe(201);
        expect((await Item.findOne({ modelNumber: 'W-1' })).quantity).toBe(8);
    });
    test.each([0.5, 1.5])('group sale rejects %p', async (q) => {
        const c = await tenant(); await makeItem(c);
        const r = await c.post('/api/sales/group', { items: [{ modelNumber: 'W-1', name: 'صنف', quantity: q, price: 10.99 }] });
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/عدد(اً|ا) صحيح/);
    });
    test.each([0.5, 1.5])('purchase rejects %p', async (q) => {
        const c = await tenant(); await makeItem(c);
        const r = await c.post('/api/purchases', { modelNumber: 'W-1', name: 'صنف', quantity: q, price: 5, supplier: 'مورد' });
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/عدد(اً|ا) صحيح/);
    });
    test('purchase invoice rejects 1.5 (qty)', async () => {
        const c = await tenant(); const item = await makeItem(c);
        const sup = await c.post('/api/suppliers', { name: 'مورد', phone: '01000000000' });
        const r = await c.post('/api/purchase-invoices', { supplierId: sup.body.data?._id || 'x', items: [{ itemId: item._id, qty: 1.5, unitCost: 5 }] });
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/عدد(اً|ا) صحيح/);
    });
    test.each([0.5, 1.5])('inventory adjustment rejects %p', async (q) => {
        const c = await tenant(); const item = await makeItem(c);
        const r = await c.post('/api/inventory-adjustments', { itemId: item._id, qtyDelta: q });
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/عدد(اً|ا) صحيح/);
    });
    test('inventory adjustment whole delta passes', async () => {
        const c = await tenant(); const item = await makeItem(c);
        const r = await c.post('/api/inventory-adjustments', { itemId: item._id, qtyDelta: 3 });
        expect(r.status).toBe(201);
    });
    test.each([0.5, 1.5])('item create rejects fractional quantity %p', async (q) => {
        const c = await tenant();
        const r = await c.post('/api/items', { modelNumber: 'W-9', name: 'x', quantity: q, price: 1, costPrice: 1, customer: 'م' });
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/عدد(اً|ا) صحيح/);
    });
    test.each([0.5, 1.5])('return rejects %p with 400 (not 500)', async (q) => {
        const c = await tenant(); await makeItem(c);
        const s = await c.post('/api/sales', sale(3));
        expect(s.status).toBe(201);
        const r = await c.post('/api/returns', { saleInvoiceId: s.body.data._id, quantity: q, reason: 'x' });
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/عدد(اً|ا) صحيح/);
    });
    test('return of whole quantity passes', async () => {
        const c = await tenant(); await makeItem(c);
        const s = await c.post('/api/sales', sale(3));
        const r = await c.post('/api/returns', { saleInvoiceId: s.body.data._id, quantity: 1, reason: 'x' });
        expect(r.status).toBe(201);
    });
});
