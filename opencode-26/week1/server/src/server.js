import 'dotenv/config';
import {getEncryptionKey} from  './config/gmail.config.js'

import app from './app.js';
import { connectDB } from './config/db.js';

const PORT = process.env.PORT || 5000;

async function startServer() {
  const mykey=getEncryptionKey();
  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer();
