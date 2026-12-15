import 'dotenv/config';
import { validateEncryptionConfig } from './config/gmail.config.js';

const PORT = process.env.PORT || 5000;

async function startServer() {
  validateEncryptionConfig();

  const { default: app } = await import('./app.js');
  const { connectDB } = await import('./config/db.js');

  await connectDB();

  app.listen(PORT, () => {
    console.log(`SubSentry API running on port ${PORT}`);
  });
}

startServer();
