const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const User = require('../models/User');
const Supplier = require('../models/Supplier');
const PurchaseInvoice = require('../models/PurchaseInvoice');
const SaleInvoice = require('../models/SaleInvoice');
const Client = require('../models/Client');
const { cleanSearch, escapeRegex } = require('../utils/search');

beforeAll(async () => await dbHandler.connect(), 60000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

let seq = 0;
async function tenant() {
    seq += 1;
    const username = `searchuser${seq}`;
    await request(app).post('/api/auth/register').send({
        username, password: 'password123', companyName: 'Search Co', email: `s${seq}${Date.now()}@test.com`,
    });
    const login = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    const user = await User.findOne({ username });
    return { token: login.body.data.token, customerId: user.customerId };
}

const get = (t, url) => request(app).get(url).set('Authorization', `Bearer ${t.token}`);

describe('utils/search', () => {
    test('cleanSearch ينضف ويقصّ ويرفض غير النصوص', () => {
        expect(cleanSearch('  ahmed   ali ')).toBe('ahmed ali');
        expect(cleanSearch({ $ne: 'x' })).toBe('');
        expect(cleanSearch(['a'])).toBe('');
        expect(cleanSearch('a'.repeat(500))).toHaveLength(100);
    });
    test('escapeRegex يهرّب كل الرموز الخاصة', () => {
        expect(new RegExp(escapeRegex('a.b*(c')).test('a.b*(c')).toBe(true);
        expect(new RegExp(escapeRegex('a.b')).test('axb')).toBe(false);
    });
});

describe('بحث الموردين', () => {
    test('بالاسم والتليفون، وبدون حساسية حالة، ومعزول بين الشركات', async () => {
        const a = await tenant();
        const b = await tenant();
        await Supplier.create([
            { customerId: a.customerId, name: 'مؤسسة النور', phone: '01011111111' },
            { customerId: a.customerId, name: 'Delta Trading', phone: '01022222222' },
            { customerId: b.customerId, name: 'Delta Other Tenant' },
        ]);
        let res = await get(a, '/api/suppliers?search=delta');
        expect(res.statusCode).toBe(200);
        expect(res.body.data.map((s) => s.name)).toEqual(['Delta Trading']);
        expect(res.body.pagination.total).toBe(1);

        res = await get(a, '/api/suppliers?search=' + encodeURIComponent('النور'));
        expect(res.body.data).toHaveLength(1);

        res = await get(a, '/api/suppliers?search=0102222');
        expect(res.body.data[0].name).toBe('Delta Trading');

        res = await get(a, '/api/suppliers');
        expect(res.body.data).toHaveLength(2);
    });

    test('رموز regex تتعامل كنص عادي، ومحاولة حقن object تتتجاهل', async () => {
        const a = await tenant();
        await Supplier.create([{ customerId: a.customerId, name: 'Alpha' }, { customerId: a.customerId, name: 'Beta (X)' }]);
        let res = await get(a, '/api/suppliers?search=.*');
        expect(res.statusCode).toBe(200);
        expect(res.body.data).toHaveLength(0);
        res = await get(a, '/api/suppliers?search=' + encodeURIComponent('(X'));
        expect(res.statusCode).toBe(200);
        expect(res.body.data.map((s) => s.name)).toEqual(['Beta (X)']);
        res = await get(a, '/api/suppliers?search[$ne]=zzz');
        expect(res.statusCode).toBe(200);
        expect(res.body.data).toHaveLength(2);
    });
});

describe('بحث فواتير المشتريات', () => {
    test('برقم الفاتورة أو اسم المورد، ومعزول بين الشركات', async () => {
        const a = await tenant();
        const b = await tenant();
        const s1 = await Supplier.create({ customerId: a.customerId, name: 'مورد الأمل' });
        const s2 = await Supplier.create({ customerId: a.customerId, name: 'Zed Supplies' });
        const sb = await Supplier.create({ customerId: b.customerId, name: 'مورد الأمل' });
        const base = { items: [{ itemId: new mongoose.Types.ObjectId(), qty: 1, unitCost: 10, lineTotal: 10 }], subTotal: 10, grandTotal: 10 };
        await PurchaseInvoice.create([
            { customerId: a.customerId, invoiceNumber: 'INV-1001', supplierId: s1._id, ...base },
            { customerId: a.customerId, invoiceNumber: 'INV-2002', supplierId: s2._id, ...base },
            { customerId: b.customerId, invoiceNumber: 'INV-1001', supplierId: sb._id, ...base },
        ]);
        let res = await get(a, '/api/purchase-invoices?search=2002');
        expect(res.statusCode).toBe(200);
        expect(res.body.data.map((i) => i.invoiceNumber)).toEqual(['INV-2002']);
        res = await get(a, '/api/purchase-invoices?search=' + encodeURIComponent('الأمل'));
        expect(res.body.data.map((i) => i.invoiceNumber)).toEqual(['INV-1001']);
        expect(res.body.pagination.total).toBe(1);
        res = await get(a, '/api/purchase-invoices?search=.*');
        expect(res.body.data).toHaveLength(0);
        res = await get(a, '/api/purchase-invoices');
        expect(res.body.data).toHaveLength(2);
    });
});

describe('بحث فواتير المبيعات', () => {
    test('باسم المنتج/الموديل/العميل، وتفضل الفاتورة كاملة (كل أسطر المجموعة)', async () => {
        const a = await tenant();
        const b = await tenant();
        const client = await Client.create({ customerId: a.customerId, name: 'محمود العميل', code: 'C-1' });
        const line = (o) => ({ quantity: 1, price: 10, total: 10, costPrice: 5, totalCost: 5, ...o });
        await SaleInvoice.create([
            line({ customerId: a.customerId, modelNumber: 'AA-1', name: 'سماعة', invoiceGroupId: 'G1', clientId: client._id }),
            line({ customerId: a.customerId, modelNumber: 'BB-2', name: 'شاحن', invoiceGroupId: 'G1', clientId: client._id }),
            line({ customerId: a.customerId, modelNumber: 'CC-3', name: 'كابل', invoiceGroupId: 'G2', clientName: 'سمير' }),
            line({ customerId: b.customerId, modelNumber: 'AA-1', name: 'سماعة' }),
        ]);
        let res = await get(a, '/api/sales?search=' + encodeURIComponent('سماعة'));
        expect(res.statusCode).toBe(200);
        expect(res.body.data.map((s) => s.modelNumber).sort()).toEqual(['AA-1', 'BB-2']);
        res = await get(a, '/api/sales?search=' + encodeURIComponent('محمود'));
        expect(res.body.data).toHaveLength(2);
        res = await get(a, '/api/sales?search=' + encodeURIComponent('سمير'));
        expect(res.body.data.map((s) => s.modelNumber)).toEqual(['CC-3']);
        expect(res.body.pagination.total).toBe(1);
        res = await get(a, '/api/sales?search=.*');
        expect(res.body.data).toHaveLength(0);
        res = await get(a, '/api/sales');
        expect(res.body.data).toHaveLength(3);
    });
});
