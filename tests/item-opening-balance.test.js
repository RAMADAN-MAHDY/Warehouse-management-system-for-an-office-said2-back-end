const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const Item = require('../models/Item');
const StockMovement = require('../models/StockMovement');
const InventoryAdjustment = require('../models/InventoryAdjustment');

beforeAll(async () => await dbHandler.connectReplSet(), 120000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant() {
    seq += 1;
    const username = `ob${seq}`;
    await request(app).post('/api/auth/register').send({ username, password: 'password123', companyName: 'OB Co', email: `ob${seq}${Date.now()}@test.com` });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    return login.body.data.token;
}
const post = (t, body) => request(app).post('/api/items').set('Authorization', `Bearer ${t}`).send(body);
const base = { modelNumber: 'OB-1', name: 'صنف', price: 20, costPrice: 5, customer: 'مصنع' };

describe('إضافة صنف: الرصيد الافتتاحي', () => {
    test('1) كمية 5 → الصنف بـ5 + تسوية «رصيد افتتاحي» 5 + حركة IN واحدة', async () => {
        const t = await tenant();
        const r = await post(t, { ...base, quantity: 5 });
        expect(r.status).toBe(201);
        expect(r.body.data.quantity).toBe(5);
        const adj = await InventoryAdjustment.find({ itemId: r.body.data._id });
        expect(adj).toHaveLength(1);
        expect([adj[0].qtyDelta, adj[0].reason]).toEqual([5, 'رصيد افتتاحي']);
        const mv = await StockMovement.find({ itemId: r.body.data._id });
        expect(mv).toHaveLength(1);
        expect([mv[0].qty, mv[0].direction, mv[0].reason, mv[0].referenceType]).toEqual([5, 'IN', 'ADJUSTMENT', 'INVENTORY_ADJUSTMENT']);
        expect(String(mv[0].referenceId)).toBe(String(adj[0]._id));
        expect((await Item.findById(r.body.data._id)).costPrice).toBe(5);
    });
    test('2) من غير كمية → ينجح بصفر ومن غير أي حركة أو تسوية', async () => {
        const t = await tenant();
        const r = await post(t, base);
        expect(r.status).toBe(201);
        expect(r.body.data.quantity).toBe(0);
        expect(await StockMovement.countDocuments({})).toBe(0);
        expect(await InventoryAdjustment.countDocuments({})).toBe(0);
    });
    test('3) كمية 0 صراحة → صفر ومن غير حركة', async () => {
        const t = await tenant();
        const r = await post(t, { ...base, quantity: 0 });
        expect(r.status).toBe(201);
        expect(await StockMovement.countDocuments({})).toBe(0);
    });
    test('4) كمية سالبة أو نص → 400 ومفيش صنف', async () => {
        const t = await tenant();
        expect((await post(t, { ...base, quantity: -1 })).status).toBe(400);
        expect((await post(t, { ...base, quantity: 'abc' })).status).toBe(400);
        expect(await Item.countDocuments({})).toBe(0);
    });
    test('5) لو التسوية فشلت الصنف مايتضافش (معاملة واحدة)', async () => {
        const t = await tenant();
        const spy = jest.spyOn(StockMovement, 'create').mockRejectedValueOnce(new Error('boom'));
        const r = await post(t, { ...base, quantity: 7 });
        spy.mockRestore();
        expect(r.status).toBe(500);
        expect(await Item.countDocuments({})).toBe(0);
        expect(await InventoryAdjustment.countDocuments({})).toBe(0);
    });
    test('6) الأصناف القديمة ما اتلمستش، والتعديل لسه مقفول على الكمية', async () => {
        const t = await tenant();
        const old = await post(t, { ...base, modelNumber: 'OLD', quantity: 0 });
        await Item.updateOne({ _id: old.body.data._id }, { quantity: 12 }); // محاكاة صنف قديم بكمية من غير حركة
        await post(t, { ...base, quantity: 3 });
        expect((await Item.findById(old.body.data._id)).quantity).toBe(12);
        expect(await StockMovement.countDocuments({ itemId: old.body.data._id })).toBe(0);
        const put = await request(app).put(`/api/items/${old.body.data._id}`).set('Authorization', `Bearer ${t}`).send({ quantity: 99 });
        expect(put.status).toBe(400);
    });
});
