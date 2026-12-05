const request = require('supertest');
const app = require('../api/server');
const dbHandler = require('./db-handler');
const User = require('../models/User');

beforeAll(async () => await dbHandler.connect(), 60000);
afterEach(async () => await dbHandler.clearDatabase());
afterAll(async () => await dbHandler.closeDatabase());

const auth = (t) => ({ Authorization: `Bearer ${t}` });

async function register(username) {
    const res = await request(app).post('/api/auth/register').send({
        email: `${username}@test.com`,
        username,
        password: 'password123',
        companyName: 'شركة الاختبار',
    });
    expect(res.statusCode).toEqual(201);
    return { token: res.body.data.token, user: res.body.data.user, customerId: res.body.data.customerId };
}

async function login(username) {
    const res = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
    expect(res.statusCode).toEqual(200);
    return res.body.data.token;
}

const newItem = { modelNumber: 'TEAM-1', name: 'صنف الفريق', quantity: 5, price: 100, costPrice: 60, customer: 'مورد' };

describe('إدارة أعضاء الفريق', () => {
    it('401 من غير توكن على كل مسارات الفريق', async () => {
        const calls = [
            request(app).get('/api/team'),
            request(app).post('/api/team').send({}),
            request(app).put('/api/team/650000000000000000000000/role').send({ role: 'viewer' }),
            request(app).delete('/api/team/650000000000000000000000'),
        ];
        for (const res of await Promise.all(calls)) expect(res.statusCode).toEqual(401);
    });

    it('الأدمن بيضيف عضو بنفس customerId والبيانات مشتركة', async () => {
        const admin = await register('owner_a');

        // أول ما الأدمن يضيف عضو، لازم فهرس التفرد القديم يتشال (محاكاة لقاعدة الإنتاج)
        // محاكاة قاعدة الإنتاج: الفهرس القديم كان unique بنفس الاسم
        await User.collection.dropIndex('customerId_1').catch(() => {});
        await User.collection.createIndex({ customerId: 1 }, { unique: true, name: 'customerId_1' });

        const created = await request(app).post('/api/team').set(auth(admin.token)).send({
            username: 'member_editor',
            email: 'member_editor@test.com',
            password: 'password123',
            role: 'editor',
        });
        expect(created.statusCode).toEqual(201);
        expect(created.body.data.role).toEqual('editor');

        const dbMember = await User.findOne({ username: 'member_editor' });
        expect(dbMember.customerId).toEqual(admin.customerId);
        expect(dbMember.password).not.toEqual('password123'); // الباسورد متشفر

        // الأدمن بيعمل صنف، والعضو بيشوفه (نفس الشركة)
        const item = await request(app).post('/api/items').set(auth(admin.token)).send(newItem);
        expect(item.statusCode).toEqual(201);

        const memberToken = await login('member_editor');
        const list = await request(app).get('/api/items').set(auth(memberToken));
        expect(list.statusCode).toEqual(200);
        expect(list.body.data.length).toBeGreaterThan(0);

        // الـeditor بيكتب بس ممنوع من الحذف
        const del = await request(app).delete(`/api/items/${item.body.data._id}`).set(auth(memberToken));
        expect(del.statusCode).toEqual(403);

        // والأدمن بس اللي بيدير الفريق
        const teamAsMember = await request(app).get('/api/team').set(auth(memberToken));
        expect(teamAsMember.statusCode).toEqual(403);
    });

    it('viewer بيقرأ بس وممنوع من الكتابة', async () => {
        const admin = await register('owner_b');
        await request(app).post('/api/team').set(auth(admin.token)).send({
            username: 'member_viewer', email: 'member_viewer@test.com', password: 'password123', role: 'viewer',
        });

        const viewerToken = await login('member_viewer');
        const read = await request(app).get('/api/items').set(auth(viewerToken));
        expect(read.statusCode).toEqual(200);

        const write = await request(app).post('/api/items').set(auth(viewerToken)).send(newItem);
        expect(write.statusCode).toEqual(403);
    });

    it('العضو ما يقدرش يغيّر دوره ولا يشيل حد ولا يشيل نفسه، والأدمن ما يشيلش نفسه', async () => {
        const admin = await register('owner_c');
        const member = await request(app).post('/api/team').set(auth(admin.token)).send({
            username: 'member_x', email: 'member_x@test.com', password: 'password123', role: 'editor',
        });
        const memberId = member.body.data._id;

        const memberToken = await login('member_x');
        const selfRole = await request(app).put(`/api/team/${memberId}/role`).set(auth(memberToken)).send({ role: 'admin' });
        expect(selfRole.statusCode).toEqual(403);

        const adminSelf = await request(app).put(`/api/team/${admin.user._id}/role`).set(auth(admin.token)).send({ role: 'viewer' });
        expect(adminSelf.statusCode).toEqual(403);

        const adminSelfDelete = await request(app).delete(`/api/team/${admin.user._id}`).set(auth(admin.token));
        expect(adminSelfDelete.statusCode).toEqual(403);
    });

    it('تغيير الدور وشيل الوصول بيشتغلوا للأدمن', async () => {
        const admin = await register('owner_d');
        const member = await request(app).post('/api/team').set(auth(admin.token)).send({
            username: 'member_y', email: 'member_y@test.com', password: 'password123', role: 'editor',
        });
        const memberId = member.body.data._id;

        const promoted = await request(app).put(`/api/team/${memberId}/role`).set(auth(admin.token)).send({ role: 'viewer' });
        expect(promoted.statusCode).toEqual(200);
        expect((await User.findById(memberId)).role).toEqual('viewer');

        const removed = await request(app).delete(`/api/team/${memberId}`).set(auth(admin.token));
        expect(removed.statusCode).toEqual(200);
        expect(await User.findById(memberId)).toBeNull();
    });

    it('مفيش وصول لعضو شركة تانية', async () => {
        const companyA = await register('owner_e');
        const companyB = await register('owner_f');
        const memberA = await request(app).post('/api/team').set(auth(companyA.token)).send({
            username: 'member_a', email: 'member_a@test.com', password: 'password123', role: 'viewer',
        });
        const memberAId = memberA.body.data._id;

        const crossRole = await request(app).put(`/api/team/${memberAId}/role`).set(auth(companyB.token)).send({ role: 'admin' });
        expect(crossRole.statusCode).toEqual(404);

        const crossDelete = await request(app).delete(`/api/team/${memberAId}`).set(auth(companyB.token));
        expect(crossDelete.statusCode).toEqual(404);

        const listB = await request(app).get('/api/team').set(auth(companyB.token));
        expect(listB.body.data.length).toEqual(1); // نفسه بس
    });

    it('ممنوع إضافة عضو بدور superadmin', async () => {
        const admin = await register('owner_g');
        const res = await request(app).post('/api/team').set(auth(admin.token)).send({
            username: 'evil', email: 'evil@test.com', password: 'password123', role: 'superadmin',
        });
        expect(res.statusCode).toEqual(400);
    });
});
