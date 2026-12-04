const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const User = require('../models/User');
const Item = require('../models/Item');
const Client = require('../models/Client');
const Representative = require('../models/Representative');

beforeAll(async () => await dbHandler.connect(), 60000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant() {
    seq += 1;
    const username = `seluser${seq}`;
    await request(app).post('/api/auth/register').send({
        username, password: 'password123', companyName: 'Sel Co', email: `sel${seq}${Date.now()}@test.com`,
    });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    const user = await User.findOne({ username });
    return { token: login.body.data.token, customerId: user.customerId };
}
const get = (t, url) => request(app).get(url).set('Authorization', `Bearer ${t.token}`);

describe('قوائم الاختيار: بحث وpagination', () => {
    test('الأصناف: بحث بالاسم والموديل + pagination + سقف limit + عزل الشركات', async () => {
        const a = await tenant();
        const b = await tenant();
        const docs = [];
        for (let i = 1; i <= 25; i++) docs.push({ customerId: a.customerId, name: `منتج ${i}`, modelNumber: `M-${i}`, quantity: 5, price: 10, customer: 'x' });
        docs.push({ customerId: a.customerId, name: 'Cable (USB)', modelNumber: 'ZZ-9', quantity: 1, price: 5, customer: 'x' });
        docs.push({ customerId: b.customerId, name: 'منتج غريب', modelNumber: 'B-1', quantity: 1, price: 5, customer: 'x' });
        await Item.create(docs);

        const p1 = await get(a, '/api/items?page=1&limit=10');
        expect(p1.body.data).toHaveLength(10);
        expect(p1.body.pagination.total).toBe(26);
        expect(p1.body.pagination.totalPages).toBe(3);
        const p3 = await get(a, '/api/items?page=3&limit=10');
        expect(p3.body.data).toHaveLength(6);

        const capped = await get(a, '/api/items?limit=1000');
        expect(capped.body.pagination.limit).toBe(100);

        const byModel = await get(a, '/api/items?search=zz-9');
        expect(byModel.body.data.map((x) => x.name)).toEqual(['Cable (USB)']);
        const byName = await get(a, `/api/items?search=${encodeURIComponent('منتج 2')}&limit=50`);
        expect(byName.body.pagination.total).toBe(7); // 2 و 20..25
        const other = await get(a, `/api/items?search=${encodeURIComponent('غريب')}`);
        expect(other.body.data).toHaveLength(0);
    });

    test('رموز regex في البحث لا تكسر الطلب وتتعامل كنص عادي', async () => {
        const a = await tenant();
        await Item.create({ customerId: a.customerId, name: 'Cable (USB)', modelNumber: 'Q1', quantity: 1, price: 1, customer: 'x' });
        for (const url of ['/api/items?search=(', '/api/clients?search=(', '/api/representatives?search=*', '/api/suppliers?search=[']) {
            const r = await get(a, url);
            expect(r.status).toBe(200);
        }
        const hit = await get(a, `/api/items?search=${encodeURIComponent('(USB)')}`);
        expect(hit.body.data).toHaveLength(1);
        const all = await get(a, `/api/items?search=${encodeURIComponent('.*')}`);
        expect(all.body.data).toHaveLength(0);
    });

    test('العملاء والمناديب: بحث + pagination', async () => {
        const a = await tenant();
        const clients = [];
        const reps = [];
        for (let i = 1; i <= 12; i++) {
            clients.push({ customerId: a.customerId, code: `C${i}`, name: `عميل ${i}`, nameNormalized: `عميل ${i}` });
            reps.push({ customerId: a.customerId, code: `R${i}`, name: `مندوب ${i}`, nameNormalized: `مندوب ${i}` });
        }
        await Client.create(clients);
        await Representative.create(reps);
        const c = await get(a, `/api/clients?limit=5&page=2`);
        expect(c.body.data).toHaveLength(5);
        const cs = await get(a, `/api/clients?search=${encodeURIComponent('عميل 1')}&limit=50`);
        expect(cs.body.pagination.total).toBe(4); // 1,10,11,12
        const rs = await get(a, `/api/representatives?search=${encodeURIComponent('مندوب 12')}`);
        expect(rs.body.data).toHaveLength(1);
    });
});
