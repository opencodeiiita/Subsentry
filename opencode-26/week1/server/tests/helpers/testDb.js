import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

let server;

export async function startDb() {
  server = await MongoMemoryServer.create();
  mongoose.set('strictQuery', false); // Match src/config/db.js without reading MONGO_URI.
  await mongoose.connect(server.getUri());
}

export async function clearDb() {
  await Promise.all(Object.values(mongoose.connection.collections).map(c => c.deleteMany({})));
}

export async function stopDb() {
  try {
    await mongoose.disconnect();
  } finally {
    await server?.stop();
  }
}
