const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const Item = require('../models/Item');
const StockMovement = require('../models/StockMovement');

beforeAll(async () => await dbHandler.connectReplSet(), 120000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant() {
    seq += 1;
    const username = `qty${seq}`;
    await request(app).post('/api/auth/register').send({ username, password: 'password123', companyName: 'Qty Co', email: `qty${seq}${Date.now()}@test.com` });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    return { token: login.body.data.token };
}
const api = (t) => ({
    get: (u) => request(app).get(u).set('Authorization', `Bearer ${t.token}`),
    post: (u, b) => request(app).post(u).set('Authorization', `Bearer ${t.token}`).send(b),
    put: (u, b) => request(app).put(u).set('Authorization', `Bearer ${t.token}`).send(b),
});
async function makeItem(c, over = {}) {
    const r = await c.post('/api/items', { modelNumber: 'Q-1', name: 'صنف', quantity: 10, price: 20, costPrice: 5, customer: 'مصنع', ...over });
    if (r.status !== 201) throw new Error('item: ' + JSON.stringify(r.body));
    return r.body.data;
}

describe('item edit: quantity is read-only', () => {
    test('1) changing quantity is rejected with 400 and an Arabic message; stock unchanged', async () => {
        const c = api(await tenant()); const item = await makeItem(c);
        const r = await c.put(`/api/items/${item._id}`, { quantity: 99 });
        expect(r.status).toBe(400);
        expect(r.body.message).toMatch(/فاتورة شراء/);
        expect(r.body.message).toMatch(/تسوية المخزون/);
        expect((await Item.findById(item._id)).quantity).toBe(10);
    });
    test('2) other fields still update (name, price, cost, min, category)', async () => {
        const c = api(await tenant()); const item = await makeItem(c);
        const r = await c.put(`/api/items/${item._id}`, { name: 'اسم جديد', price: 30, costPrice: 7, minQuantity: 3, category: 'ك' });
        expect(r.status).toBe(200);
        const d = await Item.findById(item._id);
        expect([d.name, d.price, d.costPrice, d.minQuantity, d.category, d.quantity]).toEqual(['اسم جديد', 30, 7, 3, 'ك', 10]);
    });
    test('3) sending the same quantity (stale client) with other edits is accepted', async () => {
        const c = api(await tenant()); const item = await makeItem(c);
        const r = await c.put(`/api/items/${item._id}`, { quantity: 10, price: 25 });
        expect(r.status).toBe(200);
        expect((await Item.findById(item._id)).price).toBe(25);
    });
    test('4) purchase invoice and stock adjustment still change quantity and record movements', async () => {
        const c = api(await tenant()); const item = await makeItem(c, { quantity: 0 });
        const sup = (await c.post('/api/suppliers', { name: 'م' })).body.data;
        const inv = await c.post('/api/purchase-invoices', { supplierId: sup._id, items: [{ itemId: item._id, qty: 10, unitCost: 5 }] });
        expect(inv.status).toBe(201);
        expect((await Item.findById(item._id)).quantity).toBe(10);
        const adj = await c.post('/api/inventory-adjustments', { itemId: item._id, qtyDelta: -3, reason: 'جرد' });
        expect(adj.status).toBe(201);
        expect((await Item.findById(item._id)).quantity).toBe(7);
        expect(await StockMovement.countDocuments({ itemId: item._id })).toBeGreaterThanOrEqual(2);
    });
    test('5) a sale still reduces stock', async () => {
        const c = api(await tenant()); const item = await makeItem(c);
        const s = await c.post('/api/sales', { modelNumber: item.modelNumber, name: item.name, quantity: 4, price: 20 });
        expect(s.status).toBe(201);
        expect((await Item.findById(item._id)).quantity).toBe(6);
    });
    test('6) another tenant cannot touch the item (404)', async () => {
        const a = api(await tenant()); const b = api(await tenant());
        const item = await makeItem(a);
        const r = await b.put(`/api/items/${item._id}`, { quantity: 1, name: 'x' });
        expect([400, 404]).toContain(r.status);
        expect((await Item.findById(item._id)).name).toBe('صنف');
    });
});
