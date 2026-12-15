import 'dotenv/config';

import { getEncryptionKey, getPreviousKey } from './config/gmail.config.js';
import app from './app.js';

const PORT = process.env.PORT || 5000;

// Isolated tests import app.js directly and never start the server.
getEncryptionKey();
getPreviousKey();

async function startServer() {
  // db.js validates MONGO_URI at import time.
  const { connectDB } = await import('./config/db.js');
  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer();
