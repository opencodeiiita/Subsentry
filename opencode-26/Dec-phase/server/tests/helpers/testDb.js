import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server-core';

let server;

export async function startDb() {
  if (mongoose.connection.readyState !== 0) throw new Error('Expected a fresh Mongoose connection');
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri('isolation'));
}

export async function stopDb() {
  if (!server) return;
  try {
    await mongoose.disconnect();
  } finally {
    await server.stop();
  }
}
