import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { startDb, stopDb } from './helpers/testDb.js';
import { Subscription } from '../src/models/Subscription.js';
import UserPreference from '../src/models/UserPreference.js';
import subscriptionRoutes from '../src/routes/subscription.routes.js';
import userPreferenceRoutes from '../src/routes/userPreference.routes.js';
import { normalizeCurrency } from '../src/constants/currency.constants.js';
import { escapeCsvValue, subscriptionsToCsv } from '../src/services/subscriptionExport.js';

process.env.NODE_ENV = 'test';
const app = express();
app.use(express.json()); app.use((req, res, next) => { if (req.headers['x-test-user-id']) req.user = { id: req.headers['x-test-user-id'] }; next(); });
app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/preferences', userPreferenceRoutes);
app.use((error, req, res, next) => res.status(500).json({ success: false, message: error.message }));
const auth = { 'x-test-user-id': 'user-1' };

beforeAll(startDb);
afterAll(stopDb);
beforeEach(async () => { await Promise.all([Subscription.deleteMany({}), UserPreference.deleteMany({})]); });

describe('currency preference', () => {
  it('normalizes supported currencies and rejects unsupported values', () => {
    expect(normalizeCurrency(' inr ')).toBe('INR');
    expect(normalizeCurrency('XXX')).toBeNull();
    expect(normalizeCurrency(null)).toBeNull();
  });
  it('defaults, persists and reloads the saved currency', async () => {
    const initial = await request(app).get('/api/preferences/display-currency').set(auth);
    expect(initial.status).toBe(200);
    expect(initial.body.data.displayCurrency).toBe('USD');
    const saved = await request(app).put('/api/preferences/display-currency').set(auth).send({ displayCurrency: 'inr' });
    expect(saved.status).toBe(200);
    expect(saved.body.data.displayCurrency).toBe('INR');
    const reloaded = await request(app).get('/api/preferences/display-currency').set(auth);
    expect(reloaded.body.data.displayCurrency).toBe('INR');
    expect(await UserPreference.countDocuments({ userId: 'user-1' })).toBe(1);
  });
  it('rejects invalid currency and unauthenticated requests', async () => {
    const invalid = await request(app).put('/api/preferences/display-currency').set(auth).send({ displayCurrency: 'XXX' });
    expect(invalid.status).toBe(400);
    const unauthenticated = await request(app).get('/api/preferences/display-currency');
    expect(unauthenticated.status).toBe(401);
  });
});

describe('subscription export', () => {
  it('escapes CSV quotes, commas, newlines and spreadsheet formulas', () => {
    expect(escapeCsvValue('A, "B"')).toBe('"A, ""B"""');
    expect(escapeCsvValue('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(subscriptionsToCsv([{ name: 'Line 1\nLine 2', amount: 10 }])).toContain('"Line 1\nLine 2"');
  });
  it('exports only the signed-in user subscriptions as CSV and JSON', async () => {
    await Subscription.create([
      { userId: 'user-1', name: 'Music, Premium', amount: 199, currency: 'INR', billingCycle: 'monthly', category: 'entertainment', status: 'active', renewalDate: new Date('2027-02-01') },
      { userId: 'user-2', name: 'Private Plan', amount: 999, currency: 'USD', billingCycle: 'monthly', category: 'other', status: 'active', renewalDate: new Date('2027-02-01') },
    ]);
    const csv = await request(app).get('/api/subscriptions/export?format=csv').set(auth);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toMatch(/subscriptions-export-.*\.csv/);
    expect(csv.text).toContain('"Music, Premium"');
    expect(csv.text).not.toContain('Private Plan');
    const json = await request(app).get('/api/subscriptions/export?format=json').set(auth);
    expect(json.status).toBe(200);
    expect(json.headers['content-type']).toContain('application/json');
    const records = JSON.parse(json.text);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ name: 'Music, Premium', amount: 199, currency: 'INR', renewalDate: '2027-02-01' });
  });
  it('rejects unsupported export formats', async () => {
    const response = await request(app).get('/api/subscriptions/export?format=xml').set(auth);
    expect(response.status).toBe(400);
  });
});
