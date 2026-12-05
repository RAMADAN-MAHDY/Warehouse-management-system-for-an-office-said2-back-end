const { MongoMemoryServer, MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');


let mongod;
let replSet;

module.exports.connect = async () => {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
    if (!process.env.MONGOMS_START_TIMEOUT) {
        process.env.MONGOMS_START_TIMEOUT = '60000';
    }
    mongod = await MongoMemoryServer.create();
    const uri = mongod.getUri();
    await mongoose.connect(uri);
};

// replica set عشان الـtransactions تشتغل زي الإنتاج (Atlas)
module.exports.connectReplSet = async () => {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
    if (!process.env.MONGOMS_START_TIMEOUT) {
        process.env.MONGOMS_START_TIMEOUT = '60000';
    }
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
};

module.exports.closeDatabase = async () => {
    if (replSet) {
        await mongoose.connection.dropDatabase();
        await mongoose.connection.close();
        await replSet.stop();
        replSet = null;
        return;
    }
    if (mongod) {
        await mongoose.connection.dropDatabase();
        await mongoose.connection.close();
        await mongod.stop();
    }
};

module.exports.clearDatabase = async () => {
    if (mongod || replSet) {
        const collections = mongoose.connection.collections;
        for (const key in collections) {
            const collection = collections[key];
            await collection.deleteMany();
        }
    }
};
