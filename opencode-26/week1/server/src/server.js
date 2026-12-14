import 'dotenv/config';

import mongoose from 'mongoose';
import { rotateGmailTokens, validateEncryptionKeys } from './config/gmail.config.js';

const PORT = process.env.PORT || 5000;

async function startServer() {
  validateEncryptionKeys();
  // Mongoose must register query hooks before the app compiles its models.
  if (process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS) {
    mongoose.plugin(rotateGmailTokens);
  }
  const { default: app } = await import('./app.js');
  const { connectDB } = await import('./config/db.js');
  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer();
