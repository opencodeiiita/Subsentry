import mongoose from 'mongoose';
import { initiateAuth } from '../src/controllers/gmail.controller.js';

// Only the database survives this process. Google is not contacted to build the URL.
await mongoose.connect(process.env.TEST_MONGO_URI);
try {
  const req = {
    user: { id: 'restart-user' },
    app: { locals: { clientUrl: 'https://client.example' } },
  };
  const res = {
    status(code) {
      throw new Error('OAuth initiation failed with status ' + code);
    },
    json({ authUrl }) {
      process.stdout.write(new URL(authUrl).searchParams.get('state'));
    },
  };
  await initiateAuth(req, res);
} finally {
  await mongoose.disconnect();
}
