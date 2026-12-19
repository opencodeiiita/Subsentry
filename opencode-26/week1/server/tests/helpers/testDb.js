import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongoServer = null;

/**
 * Start an in-memory MongoDB instance and connect Mongoose to it.
 */
export async function connectTestDb() {
    if (mongoServer) {
        return mongoServer.getUri();
    }

    mongoServer = await MongoMemoryServer.create();
    const uri = mongoServer.getUri();
    await mongoose.connect(uri);
    return uri;
}

/**
 * Delete all documents from every collection in the active test database.
 */
export async function clearTestDb() {
    const collections = mongoose.connection.collections;
    await Promise.all(
        Object.values(collections).map((collection) => collection.deleteMany({}))
    );
}

/**
 * Disconnect Mongoose and stop the in-memory MongoDB instance.
 */
export async function disconnectTestDb() {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
    }
    if (mongoServer) {
        await mongoServer.stop();
        mongoServer = null;
    }
}
