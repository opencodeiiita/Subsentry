import 'dotenv/config';

import { validateEncryptionKeys } from './config/gmail.config.js';
import app from './app.js';

const PORT = process.env.PORT || 5000;

async function startServer() {
  validateEncryptionKeys();
  const { connectDB } = await import('./config/db.js');
  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer();
