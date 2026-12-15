import 'dotenv/config';

import app from './app.js';
import { validateEncryptionConfig } from './config/gmail.config.js';

const PORT = process.env.PORT || 5000;

export function validateStartupConfig() {
  validateEncryptionConfig();
}

export async function startServer() {
  validateStartupConfig();
  const { connectDB } = await import('./config/db.js');
  await connectDB();

  return app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

const isIsolatedUnitTest =
  process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);

if (!isIsolatedUnitTest) {
  startServer().catch((err) => {
    console.error('Fatal startup error:', err.message);
    process.exit(1);
  });
}
