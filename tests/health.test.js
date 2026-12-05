const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../api/server');
const dbHandler = require('./db-handler');

describe('Health Check API', () => {
    afterEach(async () => {
        delete global._mongoose;
        if (mongoose.connection.readyState === 1) await dbHandler.closeDatabase();
        else await mongoose.disconnect();
    });

    it('should return 200 OK', async () => {
        const res = await request(app).get('/api/health');
        expect(res.statusCode).toEqual(200);
        expect(res.body).toHaveProperty('status', 'ok');
    });

    it('reports db_connected:false when there is no connection', async () => {
        const res = await request(app).get('/api/health');
        expect(res.body.db_connected).toBe(false);
    });

    it('reports db_connected:true when connected', async () => {
        await dbHandler.connect();
        const res = await request(app).get('/api/health');
        expect(res.body.db_connected).toBe(true);
    });

    it('waits for a connection that is still opening (cold start) and then reports true', async () => {
        global._mongoose = new Promise((resolve) => setTimeout(() => dbHandler.connect().then(resolve), 300));
        const res = await request(app).get('/api/health');
        expect(res.body.db_connected).toBe(true);
    });

    it('does not hang when the pending connection fails: answers false', async () => {
        global._mongoose = Promise.reject(new Error('boom'));
        global._mongoose.catch(() => {});
        const res = await request(app).get('/api/health');
        expect(res.statusCode).toBe(200);
        expect(res.body.db_connected).toBe(false);
    });
});
