import 'dotenv/config';

import app from './app.js';
import { connectDB } from './config/db.js';
import { validateTokenEncryptionConfig } from './config/gmail.config.js';

const PORT = process.env.PORT || 5000;

async function startServer() {
  if (process.env.NODE_ENV !== 'test') {
    validateTokenEncryptionConfig();
  }

  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer();
