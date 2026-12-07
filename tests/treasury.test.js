const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const User = require('../models/User');
const TreasuryEntry = require('../models/TreasuryEntry');
const TreasuryAccount = require('../models/TreasuryAccount');

// في التطوير بنقدر نشغل mongod محلي ونمرر رابطته في TEST_MONGO_URI
const TEST_URI = process.env.TEST_MONGO_URI;

beforeAll(async () => {
    if (TEST_URI) {
        await mongoose.connect(TEST_URI);
        return;
    }
    await dbHandler.connectReplSet();
}, 120000);
afterEach(async () => {
    if (TEST_URI) {
        const collections = mongoose.connection.collections;
        for (const key in collections) await collections[key].deleteMany({});
        return;
    }
    await dbHandler.clearDatabase();
});
afterAll(async () => {
    if (TEST_URI) {
        await mongoose.connection.dropDatabase();
        await mongoose.connection.close();
        return;
    }
    await dbHandler.closeDatabase();
});

let seq = 0;
async function tenant(role) {
    seq += 1;
    const username = `trs${seq}`;
    await request(app).post('/api/auth/register').send({
        username,
        password: 'password123',
        companyName: 'Treasury Co',
        email: `trs${seq}${Date.now()}@test.com`,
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

async function makeAccount(c, name, type = 'cash', openingBalance = 0) {
    const res = await c.post('/api/treasury/accounts', { name, type, openingBalance });
    if (res.status !== 201) throw new Error('account: ' + JSON.stringify(res.body));
    return res.body.data;
}

const balanceOf = async (c, accountId) => {
    const res = await c.get('/api/treasury/accounts');
    const account = res.body.data.find((a) => a._id === accountId);
    return account ? account.balance : null;
};

describe('الخزينة: الصناديق والحركات', () => {
    test('1) صندوق جديد برصيد افتتاحي، والقبض والصرف بيعدلوا الرصيد', async () => {
        const c = api(await tenant());
        const cash = await makeAccount(c, 'الخزينة الرئيسية', 'cash', 1000);

        expect(await balanceOf(c, cash._id)).toBe(1000);

        const income = await c.post('/api/treasury/entries', {
            accountId: cash._id,
            direction: 'in',
            amount: 250.5,
            method: 'cash',
            description: 'تحصيل من عميل',
        });
        expect(income.status).toBe(201);

        const outcome = await c.post('/api/treasury/entries', {
            accountId: cash._id,
            direction: 'out',
            amount: 100,
            method: 'cash',
            description: 'مصاريف نقل',
        });
        expect(outcome.status).toBe(201);

        expect(await balanceOf(c, cash._id)).toBe(1150.5);

        const list = await c.get('/api/treasury/entries');
        expect(list.body.pagination.total).toBe(2);
        expect(list.body.totals.totalIn).toBe(250.5);
        expect(list.body.totals.totalOut).toBe(100);
    });

    test('2) التحويل بين صندوقين بينقل الرصيد من غير ما يغيّر الإجمالي', async () => {
        const c = api(await tenant());
        const cash = await makeAccount(c, 'كاش', 'cash', 500);
        const bank = await makeAccount(c, 'بنك', 'bank', 0);

        const transfer = await c.post('/api/treasury/transfers', {
            fromAccountId: cash._id,
            toAccountId: bank._id,
            amount: 200,
            description: 'إيداع في البنك',
        });
        expect(transfer.status).toBe(201);
        expect(transfer.body.data.entries.length).toBe(2);

        expect(await balanceOf(c, cash._id)).toBe(300);
        expect(await balanceOf(c, bank._id)).toBe(200);

        const summary = await c.get('/api/treasury/summary');
        expect(summary.body.data.cash).toBe(300);
        expect(summary.body.data.bank).toBe(200);
        expect(summary.body.data.total).toBe(500);
    });

    test('3) التحويل لنفس الصندوق مرفوض', async () => {
        const c = api(await tenant());
        const cash = await makeAccount(c, 'كاش', 'cash', 100);

        const res = await c.post('/api/treasury/transfers', {
            fromAccountId: cash._id,
            toAccountId: cash._id,
            amount: 50,
        });
        expect(res.status).toBe(400);
    });

    test('4) العزل بين الشركات: مفيش شركة تشوف صناديق غيرها أو تسجل عليها', async () => {
        const c1 = api(await tenant());
        const c2 = api(await tenant());
        const cash = await makeAccount(c1, 'صندوق شركة أولى', 'cash', 700);

        const list2 = await c2.get('/api/treasury/accounts');
        expect(list2.body.data).toEqual([]);

        const attempt = await c2.post('/api/treasury/entries', {
            accountId: cash._id,
            direction: 'in',
            amount: 100,
            description: 'محاولة من شركة تانية',
        });
        expect(attempt.status).toBe(404);
        expect(await TreasuryEntry.countDocuments({ customerId: { $ne: null } })).toBe(0);
    });

    test('5) الحركة اليدوية تتلغي، والمرتبطة بمستند ما تتلغي من الخزينة', async () => {
        const c = api(await tenant());
        const cash = await makeAccount(c, 'كاش', 'cash', 0);

        const manual = await c.post('/api/treasury/entries', {
            accountId: cash._id,
            direction: 'in',
            amount: 300,
            description: 'قبض يدوي',
        });

        const linked = await TreasuryEntry.create({
            customerId: (await TreasuryAccount.findById(cash._id).lean()).customerId,
            accountId: cash._id,
            direction: 'in',
            amount: 50,
            description: 'مرتبطة بفاتورة',
            referenceType: 'sale_invoice',
            referenceId: 'abc123',
        });

        const voidManual = await c.post(`/api/treasury/entries/${manual.body.data._id}/void`, { reason: 'تسجيل بالغلط' });
        expect(voidManual.status).toBe(200);
        expect(await balanceOf(c, cash._id)).toBe(50);

        const voidLinked = await c.post(`/api/treasury/entries/${linked._id}/void`, { reason: 'محاولة' });
        expect(voidLinked.status).toBe(400);
    });

    test('6) ما ينفعش تقفل صندوق رصيده مش صفر', async () => {
        const c = api(await tenant());
        const cash = await makeAccount(c, 'كاش', 'cash', 120);

        const closed = await c.post(`/api/treasury/accounts/${cash._id}/close`);
        expect(closed.status).toBe(400);

        await c.post('/api/treasury/entries', {
            accountId: cash._id,
            direction: 'out',
            amount: 120,
            description: 'تصفية',
        });
        const closedNow = await c.post(`/api/treasury/accounts/${cash._id}/close`);
        expect(closedNow.status).toBe(200);
    });

    test('8) حذف الصندوق: مرفوض مع حركة سارية، ومسموح بعد إلغائها', async () => {
        const c = api(await tenant());
        const other = api(await tenant());
        const cash = await makeAccount(c, 'صندوق هيتحذف', 'cash', 200);

        const entry = await c.post('/api/treasury/entries', {
            accountId: cash._id,
            direction: 'in',
            amount: 200,
            description: 'قبض',
        });

        const blocked = await c.del(`/api/treasury/accounts/${cash._id}`);
        expect(blocked.status).toBe(400);
        expect(await TreasuryAccount.countDocuments({ _id: cash._id })).toBe(1);

        // شركة تانية ما تقدرش تحذفه
        const foreign = await other.del(`/api/treasury/accounts/${cash._id}`);
        expect(foreign.status).toBe(404);

        await c.post(`/api/treasury/entries/${entry.body.data._id}/void`, { reason: 'تجربة' });
        const deleted = await c.del(`/api/treasury/accounts/${cash._id}`);
        expect(deleted.status).toBe(200);
        expect(await TreasuryAccount.countDocuments({ _id: cash._id })).toBe(0);
        // الحركات الملغية بتتشال مع الصندوق
        expect(await TreasuryEntry.countDocuments({ accountId: cash._id })).toBe(0);
    });

    test('9) التحقق ما بيشيلش accountId من دفعة البيع ولا دفعة المشتريات', () => {
        const { addSaleInvoicePaymentSchema } = require('../validations/saleValidation');
        const { createPaymentSchema } = require('../validations/purchaseInvoicePaymentValidation');
        const id = '507f1f77bcf86cd799439011';
        const saleOk = addSaleInvoicePaymentSchema.validate({ amount: 100, accountId: id }, { stripUnknown: true });
        expect(saleOk.error).toBeUndefined();
        expect(saleOk.value.accountId).toBe(id);
        const purchaseOk = createPaymentSchema.validate({ amount: 50, accountId: id }, { stripUnknown: true });
        expect(purchaseOk.error).toBeUndefined();
        expect(purchaseOk.value.accountId).toBe(id);
    });
});

describe('الخزينة: الربط بفواتير البيع (توافق للخلف)', () => {
    test('10) دفعة فاتورة بيع من غير صندوق بترفض، ومع صندوق بتسجل قبض', async () => {
        const c = api(await tenant());
        const cash = await makeAccount(c, 'كاش', 'cash', 0);

        const item = await c.post('/api/items', {
            modelNumber: 'TRS-1',
            name: 'صنف خزينة',
            price: 100,
            costPrice: 50,
            quantity: 10,
            customer: 'م',
        });
        expect(item.status).toBe(201);

        const plainSale = await c.post('/api/sales', { modelNumber: 'TRS-1', name: 'صنف خزينة', quantity: 1, price: 100 });
        expect(plainSale.status).toBe(201);
        // الصندوق بقى إلزامي: دفعة من غير صندوق بترفض برسالة عربي
        const plainPay = await c.post(`/api/sales/${plainSale.body.data._id}/payment`, { amount: 100, method: 'cash' });
        expect(plainPay.status).toBe(400);
        expect(String(plainPay.body.message || '')).toContain('الصندوق');
        expect(await TreasuryEntry.countDocuments({ referenceType: 'sale_invoice' })).toBe(0);

        const linkedSale = await c.post('/api/sales', { modelNumber: 'TRS-1', name: 'صنف خزينة', quantity: 1, price: 100 });
        const linkedPay = await c.post(`/api/sales/${linkedSale.body.data._id}/payment`, {
            amount: 100,
            method: 'cash',
            accountId: cash._id,
        });
        expect(linkedPay.status).toBe(200);

        const entries = await TreasuryEntry.find({ referenceType: 'sale_invoice' }).lean();
        expect(entries.length).toBe(1);
        expect(entries[0].direction).toBe('in');
        expect(entries[0].amount).toBe(100);
        expect(String(entries[0].accountId)).toBe(String(cash._id));
        expect(await balanceOf(c, cash._id)).toBe(100);
    });
});

describe('الخزينة: الدفعة الأولى وقت إنشاء الفاتورة', () => {
    test('8) دفعة أولى في فاتورة بيع تدخل الصندوق، ودفعة أولى في فاتورة مشتريات تخرج منه، وإلغاء المشتريات يرجّعها', async () => {
        const c = api(await tenant());
        const cash = await makeAccount(c, 'الخزينة الرئيسية', 'cash', 1000);

        const item = await c.post('/api/items', { modelNumber: 'INIT-1', name: 'صنف دفعة أولى', customer: 'مورد دفعة أولى', quantity: 10, price: 100, costPrice: 50 });
        expect(item.status).toBe(201);

        // من غير صندوق: مرفوض
        const noBox = await c.post('/api/sales', { modelNumber: 'INIT-1', name: 'صنف دفعة أولى', quantity: 2, price: 100, paidAmount: 150 });
        expect(noBox.status).toBe(400);
        expect(String(noBox.body.message)).toContain('صندوق');

        // فاتورة بيع بدفعة أولى 150 تدخل الصندوق
        const sale = await c.post('/api/sales', { modelNumber: 'INIT-1', name: 'صنف دفعة أولى', quantity: 2, price: 100, paidAmount: 150, accountId: cash._id });
        expect(sale.status).toBe(201);
        expect(await balanceOf(c, cash._id)).toBe(1150);

        // فاتورة مشتريات بدفعة أولى 60 تخرج من الصندوق
        const sup = await c.post('/api/suppliers', { name: 'مورد دفعة أولى', phone: '01000000009' });
        expect(sup.status).toBe(201);
        const inv = await c.post('/api/purchase-invoices', {
            supplierId: sup.body.data._id,
            items: [{ itemId: item.body.data._id, qty: 2, unitCost: 50 }],
            paidAmount: 60,
            accountId: cash._id,
        });
        expect(inv.status).toBe(201);
        expect(await balanceOf(c, cash._id)).toBe(1090);

        // إلغاء الفاتورة يرجّع الـ 60 ويلغي الحركة
        const cancel = await c.post(`/api/purchase-invoices/${inv.body.data._id}/cancel`, {});
        expect(cancel.status).toBe(200);
        expect(await balanceOf(c, cash._id)).toBe(1150);

        const purchaseEntries = await TreasuryEntry.find({ referenceType: 'purchase_invoice_payment' }).lean();
        expect(purchaseEntries.length).toBe(1);
        expect(purchaseEntries[0].status).toBe('voided');
        expect(String(purchaseEntries[0].voidReason)).toContain('إلغاء فاتورة مشتريات');
    }, 60000);
});

describe('الخزينة: الربط بالمصروفات (توافق للخلف)', () => {
    test('7) مصروف مدفوع من غير صندوق بيترفض، ومع صندوق بيعمل صرف والحذف بيلغيها', async () => {
        const c = api(await tenant());
        const cash = await makeAccount(c, 'كاش', 'cash', 0);

        // المصروف المدفوع بقى صندوقه إلزامي
        const plain = await c.post('/api/expenses', { description: 'مصروف بدون صندوق', amount: 100, paidAmount: 100 });
        expect(plain.status).toBe(400);
        expect(String(plain.body.message)).toContain('صندوق');
        expect(await TreasuryEntry.countDocuments({})).toBe(0);

        // مصروف آجل (غير مدفوع) من غير صندوق يعدي عادي لأن مفيش فلوس اتحركت
        const unpaid = await c.post('/api/expenses', { description: 'مصروف آجل', amount: 100, paidAmount: 0 });
        expect(unpaid.status).toBe(201);

        const linked = await c.post('/api/expenses', {
            description: 'فاتورة كهرباء',
            amount: 300,
            paidAmount: 300,
            accountId: cash._id,
        });
        expect(linked.status).toBe(201);

        const entries = await TreasuryEntry.find({ referenceType: 'expense' }).lean();
        expect(entries.length).toBe(1);
        expect(entries[0].direction).toBe('out');
        expect(entries[0].amount).toBe(300);
        expect(await balanceOf(c, cash._id)).toBe(-300);

        await c.del(`/api/expenses/${linked.body.data._id}`);
        expect(await TreasuryEntry.countDocuments({ status: 'active' })).toBe(0);
        expect(await balanceOf(c, cash._id)).toBe(0);
    });
});
