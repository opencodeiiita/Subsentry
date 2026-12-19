import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

let server;

/** Starts a throwaway MongoDB and connects mongoose to it, so CI needs no external database. */
export async function startDb() {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  // Build unique indexes before the first write, as a long-running server would have.
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
}

export async function clearDb() {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
}

export async function stopDb() {
  await mongoose.disconnect();
  await server?.stop();
}
