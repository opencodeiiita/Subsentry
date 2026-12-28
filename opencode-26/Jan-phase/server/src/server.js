import 'dotenv/config';

import app from './app.js';
import { connectDB } from './config/db.js';
import { validateEncryptionConfig } from './config/gmail.config.js';

const PORT = process.env.PORT || 5000;

export const validateStartupConfig = () => {
  const skipValidation =
    process.env.NODE_ENV === 'test' &&
    process.env.SKIP_STARTUP_KEY_VALIDATION === 'true';

  if (skipValidation) {
    return;
  }

  validateEncryptionConfig();
};

export async function startServer() {
  validateStartupConfig();
  await connectDB();

  return app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer().catch((err) => {
  console.error(`[Startup Error] ${err.message}`);
  process.exit(1);
});
