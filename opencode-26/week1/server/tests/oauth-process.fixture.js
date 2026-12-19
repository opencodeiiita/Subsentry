import express from 'express';
import mongoose from 'mongoose';
import gmailRoutes from '../src/routes/gmail.routes.js';

// Run the real Gmail routes in a separate process with a fixed test identity.
await mongoose.connect(process.env.TEST_MONGO_URI);
const app = express();
app.locals.clientUrl = 'https://client.example';
app.use(
  '/api/gmail',
  (req, res, next) => {
    req.user = { id: 'issuer-user' };
    next();
  },
  gmailRoutes,
);

const server = app.listen(0, '127.0.0.1', () => {
  process.send('http://127.0.0.1:' + server.address().port);
});
process.once('disconnect', () => {
  server.close(() => mongoose.disconnect());
});
