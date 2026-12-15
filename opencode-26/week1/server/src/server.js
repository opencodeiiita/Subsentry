
import 'dotenv/config';

import app from './app.js';
import { connectDB } from './config/db.js';
import { validateEncryptionKey } from './config/gmail.config.js';

const PORT = process.env.PORT || 5000;

async function startServer() {
    // Skip validation only inside Vitest isolated unit tests.
    if (!process.env.VITEST) {
        validateEncryptionKey();
    }

    await connectDB();

    app.listen(PORT, () => {
        console.log(`SubSentry API running on port ${PORT}`);
    });
}

startServer().catch((error) => {
    console.error('Server startup failed:', error.message);
    process.exit(1);
});
