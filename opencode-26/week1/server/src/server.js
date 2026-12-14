import 'dotenv/config';

import app from './app.js';
import { connectDB } from './config/db.js';
import { validateEncryptionConfig } from './config/gmail.config.js';

const PORT = process.env.PORT || 5000;

export async function startServer() {
  if (process.env.SKIP_STARTUP_VALIDATION !== 'true') {
    validateEncryptionConfig();
  }

  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

if (process.env.NODE_ENV !== 'test') {
  startServer().catch((error) => {
    console.error(`[Startup Error] ${error.message}`);
    process.exit(1);
  });
}
