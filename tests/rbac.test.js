const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const User = require('../models/User');

beforeAll(async () => await dbHandler.connect(), 60000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

async function makeUser(username, role) {
    const res = await request(app).post('/api/auth/register').send({
        email: `${username}@test.com`,
        username,
        password: 'password123',
        companyName: 'Co',
    });
    expect(res.statusCode).toEqual(201);
    if (role) await User.updateOne({ username }, { role });
    return { token: res.body.data.token, user: res.body.data.user };
}

const auth = (t) => ({ Authorization: `Bearer ${t}` });

const newItem = {
    modelNumber: 'RBAC-1',
    name: 'صنف اختبار',
    quantity: 10,
    price: 150,
    costPrice: 100,
    customer: 'Test Customer',
};

describe('401 لغير المسجل', () => {
    const routes = [
        ['get', '/api/items'],
        ['post', '/api/items'],
        ['post', '/api/sales'],
        ['post', '/api/expenses'],
        ['post', '/api/inventory-adjustments'],
        ['post', '/api/returns'],
        ['get', '/api/returns'],
        ['get', '/api/reports/summary'],
        ['get', '/api/clients'],
        ['get', '/api/suppliers'],
        ['get', '/api/notifications'],
        ['get', '/api/subscription/status'],
        ['get', '/api/superadmin/stats'],
        ['delete', '/api/items/650000000000000000000000'],
        ['delete', '/api/excel-files/650000000000000000000000'],
        ['put', '/api/sales/650000000000000000000000'],
    ];

    it.each(routes)('%s %s بيرجع 401', async (method, url) => {
        const res = await request(app)[method](url);
        expect(res.statusCode).toEqual(401);
    });
});

describe('403 للدور اللي مش من حقه', () => {
    it('viewer ممنوع من أي عملية كتابة', async () => {
        const { token } = await makeUser('viewer1', 'viewer');

        const writes = [
            ['post', '/api/items', newItem],
            ['post', '/api/expenses', { description: 'اختبار', amount: 10 }],
            ['post', '/api/sales', {}],
            ['post', '/api/inventory-adjustments', {}],
            ['post', '/api/returns', {}],
            ['post', '/api/clients', { name: 'x', phone: '01000000000' }],
        ];
        for (const [method, url, body] of writes) {
            const res = await request(app)[method](url).set(auth(token)).send(body);
            expect([url, res.statusCode]).toEqual([url, 403]);
        }
    });

    it('viewer لسه يقدر يقرأ', async () => {
        const { token } = await makeUser('viewer2', 'viewer');
        const items = await request(app).get('/api/items').set(auth(token));
        expect(items.statusCode).toEqual(200);
        const reports = await request(app).get('/api/reports/summary').set(auth(token));
        expect(reports.statusCode).toEqual(200);
        const returns = await request(app).get('/api/returns').set(auth(token));
        expect(returns.statusCode).toEqual(200);
    });

    it('editor بيكتب بس ممنوع من الحذف', async () => {
        const { token } = await makeUser('editor1', 'editor');

        const created = await request(app).post('/api/items').set(auth(token)).send(newItem);
        expect(created.statusCode).toEqual(201);

        const expense = await request(app).post('/api/expenses').set(auth(token)).send({ description: 'بند', amount: 25 });
        expect(expense.statusCode).toEqual(201);

        const del = await request(app).delete(`/api/items/${created.body.data._id}`).set(auth(token));
        expect(del.statusCode).toEqual(403);

        const delExpense = await request(app).delete(`/api/expenses/${expense.body.data._id}`).set(auth(token));
        expect(delExpense.statusCode).toEqual(403);
    });

    it('admin بيكتب ويحذف عادي (مفيش كسر للشاشات)', async () => {
        const { token } = await makeUser('admin1', 'admin');

        // بكمية صفر: الصنف اللي ليه حركة (زي الرصيد الافتتاحي) مبيتحذفش بالتصميم
        const created = await request(app).post('/api/items').set(auth(token)).send({ ...newItem, quantity: 0 });
        expect(created.statusCode).toEqual(201);

        const updated = await request(app).put(`/api/items/${created.body.data._id}`).set(auth(token)).send({ price: 175 });
        expect(updated.statusCode).toEqual(200);

        const del = await request(app).delete(`/api/items/${created.body.data._id}`).set(auth(token));
        expect(del.statusCode).toEqual(200);
    });

    it('admin يقدر يعمل تسوية مخزون', async () => {
        const { token } = await makeUser('admin2', 'admin');
        const item = await request(app).post('/api/items').set(auth(token)).send(newItem);
        const adj = await request(app).post('/api/inventory-adjustments').set(auth(token)).send({
            itemId: item.body.data._id,
            qtyDelta: 5,
            reason: 'جرد',
        });
        expect(adj.statusCode).toEqual(201);
    });
});

describe('التسجيل ميقدرش يختار دور', () => {
    it('role في جسم التسجيل بيتشال والحساب بيبقى admin', async () => {
        const res = await request(app).post('/api/auth/register').send({
            email: 'escalate@test.com',
            username: 'escalate1',
            password: 'password123',
            role: 'superadmin',
        });
        expect(res.statusCode).toEqual(201);
        expect(res.body.data.user.role).toEqual('admin');
        const dbUser = await User.findOne({ username: 'escalate1' });
        expect(dbUser.role).toEqual('admin');
    });
});
