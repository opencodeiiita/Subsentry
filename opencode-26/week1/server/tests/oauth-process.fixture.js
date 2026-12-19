import mongoose from 'mongoose';
import { initiateAuth, handleCallback } from '../src/controllers/gmail.controller.js';

const [mode, state] = process.argv.slice(2);
await mongoose.connect(process.env.TEST_MONGO_URI);
const req = { user: { id: 'restart-user' }, app: { locals: { clientUrl: 'https://client.example' } }, query: { state, error: 'access_denied' } };
let result;
const res = { status(code) { this.statusCode = code; return this; }, json(body) { result = { status: this.statusCode || 200, body }; }, redirect(location) { result = { status: 302, location }; } };
console.log = () => { };
console.error = () => { };
if (mode === 'init') await initiateAuth(req, res); else await handleCallback(req, res);
await mongoose.disconnect();
process.stdout.write(JSON.stringify(result));