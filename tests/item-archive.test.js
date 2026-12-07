const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const Item = require('../models/Item');
const User = require('../models/User');

beforeAll(async () => await dbHandler.connectReplSet(), 120000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant(role) {
    seq += 1;
    const username = `arch${seq}`;
    await request(app).post('/api/auth/register').send({
        username, password: 'password123', companyName: 'Archive Co', email: `arch${seq}${Date.now()}@test.com`,
    });
    if (role) await User.updateOne({ username }, { role });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    return login.body.data.token;
}
const api = (t) => ({
    get: (u) => request(app).get(u).set('Authorization', `Bearer ${t}`),
    post: (u, b) => request(app).post(u).set('Authorization', `Bearer ${t}`).send(b),
    put: (u, b) => request(app).put(u).set('Authorization', `Bearer ${t}`).send(b),
    del: (u) => request(app).delete(u).set('Authorization', `Bearer ${t}`),
});

async function makeItem(c, over = {}) {
    const r = await c.post('/api/items', {
        modelNumber: 'AR-1', name: 'صنف أرشيف', quantity: 0, price: 20, costPrice: 5, customer: 'مصنع', ...over,
    });
    if (r.status !== 201) throw new Error('item: ' + JSON.stringify(r.body));
    return r.body.data;
}
async function makeSupplier(c, name = 'مورد') {
    const r = await c.post('/api/suppliers', { name });
    expect(r.status).toBe(201);
    return r.body.data;
}

describe('الأرشفة: القايمة والفلتر', () => {
    test('1) الأرشفة بتشيل الصنف من القايمة العادية و«المؤرشف» بيجيبه لوحده', async () => {
        const c = api(await tenant());
        const keep = await makeItem(c, { modelNumber: 'AR-KEEP', name: 'صنف عادي' });
        const arch = await makeItem(c, { modelNumber: 'AR-ARCH', name: 'صنف بيتأرشف' });

        const res = await c.put(`/api/items/${arch._id}/archive`, {});
        expect(res.status).toBe(200);
        expect(res.body.data.archived).toBe(true);
        expect((await Item.findById(arch._id)).archived).toBe(true);

        const normal = await c.get('/api/items');
        expect(normal.status).toBe(200);
        expect(normal.body.data.map((i) => i._id)).toEqual([keep._id]);

        const archived = await c.get('/api/items?archived=true');
        expect(archived.status).toBe(200);
        expect(archived.body.data.map((i) => i._id)).toEqual([arch._id]);
        expect(archived.body.pagination.total).toBe(1);
    });

    test('2) الإرجاع بيرجّع الصنف للقايمة العادية', async () => {
        const c = api(await tenant());
        const item = await makeItem(c);
        await c.put(`/api/items/${item._id}/archive`, {});
        const back = await c.put(`/api/items/${item._id}/restore`, {});
        expect(back.status).toBe(200);
        expect(back.body.data.archived).toBe(false);
        const normal = await c.get('/api/items');
        expect(normal.body.data.map((i) => i._id)).toEqual([item._id]);
        const archived = await c.get('/api/items?archived=true');
        expect(archived.body.data).toEqual([]);
    });

    test('3) الأرشفة مبتغيّرش الكمية ولا بتعمل أي حركة مخزون', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 7 });
        const before = await Item.findById(item._id).lean();
        await c.put(`/api/items/${item._id}/archive`, {});
        const after = await Item.findById(item._id).lean();
        expect(after.quantity).toBe(before.quantity);
        expect(after.costPrice).toBe(before.costPrice);
        const mv = await c.get(`/api/items/${item._id}/movements`);
        expect(mv.status).toBe(200);
    });

    test('4) الصنف المؤرشف مبيظهرش في بحث المخزون ولا في النواقص', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { modelNumber: 'AR-LOW', name: 'صنف ناقص', quantity: 0, minQuantity: 5 });
        const found = await c.get('/api/items/search?search=AR-LOW');
        expect(found.body.data.map((i) => i._id)).toEqual([item._id]);
        const low = await c.get('/api/items?lowStock=true');
        expect(low.body.data.map((i) => i._id)).toEqual([item._id]);

        await c.put(`/api/items/${item._id}/archive`, {});

        const foundAfter = await c.get('/api/items/search?search=AR-LOW');
        expect(foundAfter.body.data).toEqual([]);
        const lowAfter = await c.get('/api/items?lowStock=true');
        expect(lowAfter.body.data).toEqual([]);
    });

    test('5) حذف صنف عليه حركة لسه ممنوع زي ما هو، والأرشفة هي البديل', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 3 });
        const del = await c.del(`/api/items/${item._id}`);
        expect(del.status).toBe(409);
        const arch = await c.put(`/api/items/${item._id}/archive`, {});
        expect(arch.status).toBe(200);
    });
});

describe('الأرشفة: العمليات الجديدة', () => {
    test('6) بيع صنف مؤرشف → 400 ومفيش فاتورة', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { modelNumber: 'AR-SALE', name: 'صنف بيع', quantity: 10 });
        await c.put(`/api/items/${item._id}/archive`, {});
        const sale = await c.post('/api/sales', { modelNumber: 'AR-SALE', name: 'صنف بيع', quantity: 1, price: 20 });
        expect(sale.status).toBe(400);
        expect(sale.body.message).toContain('مؤرشف');
        expect((await Item.findById(item._id)).quantity).toBe(10);
    });

    test('7) فاتورة شراء بصنف مؤرشف → 400 والكمية ماتتغيرش', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 4 });
        const sup = await makeSupplier(c);
        await c.put(`/api/items/${item._id}/archive`, {});
        const inv = await c.post('/api/purchase-invoices', { supplierId: sup._id, items: [{ itemId: item._id, qty: 10, unitCost: 5 }] });
        expect(inv.status).toBe(400);
        expect(inv.body.message).toContain('مؤرشف');
        expect((await Item.findById(item._id)).quantity).toBe(4);
    });

    test('8) تسوية مخزون على صنف مؤرشف → 400 والكمية ماتتغيرش', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { quantity: 6 });
        await c.put(`/api/items/${item._id}/archive`, {});
        const adj = await c.post('/api/inventory-adjustments', { itemId: item._id, qtyDelta: 5, reason: 'جرد' });
        expect(adj.status).toBe(400);
        expect(adj.body.message).toContain('مؤرشف');
        expect((await Item.findById(item._id)).quantity).toBe(6);
    });

    test('9) صنف مش مؤرشف بيكمل شغل عادي (البع بعد الأرشفة والإرجاع)', async () => {
        const c = api(await tenant());
        const item = await makeItem(c, { modelNumber: 'AR-BACK', name: 'صنف رجع', quantity: 10 });
        await c.put(`/api/items/${item._id}/archive`, {});
        await c.put(`/api/items/${item._id}/restore`, {});
        const sale = await c.post('/api/sales', { modelNumber: 'AR-BACK', name: 'صنف رجع', quantity: 2, price: 20 });
        expect(sale.status).toBe(201);
        expect((await Item.findById(item._id)).quantity).toBe(8);
    });
});

describe('الأرشفة: الصلاحيات', () => {
    test('10) المحرر بيأرشف، المشاهد ممنوع', async () => {
        const editorToken = await tenant('editor');
        const editor = api(editorToken);
        const item = await makeItem(editor, { modelNumber: 'AR-ROLE', name: 'صنف صلاحيات' });
        const ok = await editor.put(`/api/items/${item._id}/archive`, {});
        expect(ok.status).toBe(200);

        const viewerToken = await tenant('viewer');
        const viewer = api(viewerToken);
        const viewerItem = await makeItem(api(editorToken), { modelNumber: 'AR-ROLE2', name: 'صنف تاني' });
        const forbidden = await viewer.put(`/api/items/${viewerItem._id}/archive`, {});
        expect(forbidden.status).toBe(403);
        expect((await Item.findById(viewerItem._id)).archived).toBe(false);
    });

    test('11) عزل الشركات: شركة تانية ماتقدرش تأرشف صنفي', async () => {
        const c1 = api(await tenant());
        const item = await makeItem(c1, { modelNumber: 'AR-TEN', name: 'صنف شركة' });
        const c2 = api(await tenant());
        const res = await c2.put(`/api/items/${item._id}/archive`, {});
        expect(res.status).toBe(404);
        expect((await Item.findById(item._id)).archived).toBe(false);
    });
});
