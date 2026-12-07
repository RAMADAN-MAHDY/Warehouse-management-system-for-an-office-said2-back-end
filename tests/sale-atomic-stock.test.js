const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const Item = require('../models/Item');
const SaleInvoice = require('../models/SaleInvoice');

beforeAll(async () => await dbHandler.connectReplSet(), 120000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant() {
    seq += 1;
    const username = `as${seq}`;
    await request(app).post('/api/auth/register').send({ username, password: 'password123', companyName: 'AS Co', email: `as${seq}${Date.now()}@test.com` });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    const token = login.body.data.token;
    const auth = { Authorization: `Bearer ${token}` };
    return {
        token,
        auth,
        createItem: (quantity) => request(app).post('/api/items').set(auth).send({
            modelNumber: 'AS-1', name: 'صنف تزامن', quantity, price: 10, costPrice: 5, customer: 'مصنع',
        }),
        sell: (qty) => request(app).post('/api/sales').set(auth).send({ modelNumber: 'AS-1', name: 'صنف تزامن', quantity: qty, price: 10, paidAmount: 0 }),
    };
}

describe('خصم الكمية الذري (findOneAndUpdate + $inc)', () => {
    test('بيع عادي شغال والكمية بتنقص', async () => {
        const t = await tenant();
        await t.createItem(10);
        const r = await t.sell(3);
        expect(r.status).toBe(201);
        expect((await Item.findOne({ modelNumber: 'AS-1' })).quantity).toBe(7);
    });

    test('بيع أكبر من المتاح: 400 «الكمية غير متوفرة» من غير أي كتابة', async () => {
        const t = await tenant();
        await t.createItem(2);
        const r = await t.sell(5);
        expect(r.status).toBe(400);
        expect(r.body.message).toBe('الكمية غير متوفرة');
        expect((await Item.findOne({ modelNumber: 'AS-1' })).quantity).toBe(2);
        expect(await SaleInvoice.countDocuments({})).toBe(0);
    });

    test('طلبان متزامنان على صنف فيه قطعة واحدة: واحد ينجح وواحد 400 (مش 503)', async () => {
        const t = await tenant();
        await t.createItem(1);
        const results = await Promise.all([t.sell(1), t.sell(1)]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
        const failed = results.find((r) => r.status !== 201);
        expect(failed.body.message).toBe('الكمية غير متوفرة');
        expect((await Item.findOne({ modelNumber: 'AS-1' })).quantity).toBe(0);
        expect(await SaleInvoice.countDocuments({})).toBe(1);
    }, 60000);

    test('10 طلبات متزامنة على 5 قطع: 5 نجاح و5 رفض، والمخزون صفر مش سالب', async () => {
        const t = await tenant();
        await t.createItem(5);
        const results = await Promise.all(Array.from({ length: 10 }, () => t.sell(1)));
        const ok = results.filter((r) => r.status === 201).length;
        const refused = results.filter((r) => r.status === 400).length;
        const busy = results.filter((r) => r.status === 503).length;
        expect(ok).toBe(5);
        expect(refused).toBe(5);
        expect(busy).toBe(0);
        expect((await Item.findOne({ modelNumber: 'AS-1' })).quantity).toBe(0);
        expect(await SaleInvoice.countDocuments({})).toBe(5);
    }, 60000);
});
