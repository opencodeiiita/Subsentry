import 'dotenv/config';

import app from './app.js';
import { connectDB } from './config/db.js';
import { validateEncryptionConfig } from './config/gmail.config.js';

const PORT = process.env.PORT || 5000;

async function startServer() {
  // Refuse to start with a missing or malformed TOKEN_ENCRYPTION_KEY.
  // Unit tests import app.js directly, so this check always runs for the real server.
  try {
    validateEncryptionConfig();
  } catch (error) {
    console.error(`❌ Invalid token encryption config: ${error.message}`);
    process.exit(1);
  }

  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer();
