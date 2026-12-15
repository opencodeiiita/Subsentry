import 'dotenv/config';

import app from './app.js';
import { connectDB } from './config/db.js';
import { validateEncryptionConfig } from './config/gmail.config.js';

const PORT = process.env.PORT || 5000;

async function startServer() {
  // Unit tests import app.js directly, so this check runs only for a real server start.
  try {
    validateEncryptionConfig();
  } catch (error) {
    console.error(`[Config] ${error.message}`);
    process.exit(1);
  }

  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer();
