import 'dotenv/config';

import app from './app.js';
import { connectDB } from './config/db.js';
import { validateTokenEncryptionConfig } from './config/tokenCrypto.js';

const PORT = process.env.PORT || 5000;

async function startServer() {
  // Fail fast on missing/malformed encryption keys before touching the DB
  validateTokenEncryptionConfig();
  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer();
