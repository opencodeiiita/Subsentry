import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { UserPreference } from '../src/models/UserPreference.js';
import { Subscription } from '../src/models/Subscription.js';

// Route-level tests isolate Mongoose; preferences.export.test.js separately exercises
// persistence, concurrency, and tenant isolation against a real temporary database.
const USER = 'user_route_test';
const PREFS = '/api/preferences';
const EXPORT = '/api/subscriptions/export';
let token;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_ISSUER', 'https://clerk.example.com');
  token = await new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(USER)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
});
afterAll(() => vi.unstubAllEnvs());
afterEach(() => vi.restoreAllMocks());

const asUser = (method, path) => request(app)[method](path).set('Authorization', 'Bearer ' + token);

describe('signed preference routes (Mongoose stubbed)', () => {
  it('uses the token owner and returns a default without persisting', async () => {
    const read = vi.spyOn(UserPreference, 'findOne').mockReturnValue({ lean: async () => null });
    const update = vi.spyOn(UserPreference, 'findOneAndUpdate');
    const res = await asUser('get', PREFS).query({ userId: 'other' }).expect(200);
    expect(read).toHaveBeenCalledWith({ userId: USER });
    expect(update).not.toHaveBeenCalled();
    expect(res.body).toEqual({ displayCurrency: 'USD' });
  });

  it('updates only the authenticated owner with a validated atomic upsert', async () => {
    const update = vi.spyOn(UserPreference, 'findOneAndUpdate')
      .mockReturnValue({ lean: async () => ({ userId: USER, displayCurrency: 'INR' }) });
    const res = await asUser('patch', PREFS).query({ userId: 'other' })
      .send({ displayCurrency: 'INR' }).expect(200);
    expect(update).toHaveBeenCalledExactlyOnceWith(
      { userId: USER },
      { $set: { displayCurrency: 'INR' } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    );
    expect(res.body).toEqual({ displayCurrency: 'INR' });
  });

  it.each([
    {}, { displayCurrency: 'XYZ' }, { displayCurrency: 'usd' },
    { displayCurrency: { $ne: 'USD' } }, { displayCurrency: ['USD'] },
    { displayCurrency: 'USD', userId: 'other' },
  ])('rejects invalid payload %j before any DB operation', async (data) => {
    const update = vi.spyOn(UserPreference, 'findOneAndUpdate');
    await asUser('patch', PREFS).send(data).expect(400);
    expect(update).not.toHaveBeenCalled();
  });
});

function mockSubscriptions(rows) {
  const lean = vi.fn(async () => rows);
  const select = vi.fn(() => ({ lean }));
  const sort = vi.fn(() => ({ select }));
  const find = vi.spyOn(Subscription, 'find').mockReturnValue({ sort });
  return { find, select, sort };
}

describe('signed export routes (Mongoose stubbed)', () => {
  const untrusted = {
    name: '=SUM(1,2)', amount: 5, currency: 'INR', userId: USER,
    sourceCandidateId: 'internal', _id: 'internal', extraInternal: 'private',
  };

  it('queries only caller records and exports native JSON values without private fields', async () => {
    const { find, select, sort } = mockSubscriptions([untrusted]);
    const result = await asUser('get', EXPORT).query({ format: 'json', userId: 'other' }).expect(200);
    expect(find).toHaveBeenCalledExactlyOnceWith({ userId: USER });
    expect(sort).toHaveBeenCalledWith({ renewalDate: 1, _id: 1 });
    expect(select).toHaveBeenCalledWith(expect.stringContaining('-_id'));
    expect(result.body).toEqual([expect.objectContaining({ name: '=SUM(1,2)', amount: 5, currency: 'INR' })]);
    for (const field of ['userId', 'sourceCandidateId', '_id', 'extraInternal']) {
      expect(result.body[0]).not.toHaveProperty(field);
    }
    expect(result.headers['content-disposition']).toBe('attachment; filename="subscriptions.json"');
    expect(result.headers['cache-control']).toBe('no-store');
  });

  it('quotes field delimiters and escapes formula markers in a downloadable CSV', async () => {
    const names = ['=X("Q")', '+1', '-1', '@X', '\tX', '\rX', '  =X', '＝X', 'A,"B"\nC'];
    mockSubscriptions(names.map(name => ({ ...untrusted, name })));
    const result = await asUser('get', EXPORT).query({ format: 'csv' }).expect(200);
    expect(result.headers['content-type']).toMatch(/^text\/csv/);
    expect(result.headers['content-disposition']).toBe('attachment; filename="subscriptions.csv"');
    for (const name of names.slice(0, -1)) {
      expect(result.text).toContain('"' + "'" + name.replaceAll('"', '""') + '"');
    }
    expect(result.text).toContain('"A,""B""\nC"');
    expect(result.text).toContain(',5,"INR",');
  });

  it.each(['?format=xml', '', '?format=csv&format=json'])('rejects format %s before querying', async suffix => {
    const find = vi.spyOn(Subscription, 'find');
    await asUser('get', EXPORT + suffix).expect(400);
    expect(find).not.toHaveBeenCalled();
  });

  it('returns header-only CSV for a caller with no subscriptions', async () => {
    mockSubscriptions([]);
    const { text } = await asUser('get', EXPORT).query({ format: 'csv' }).expect(200);
    expect(text.split('\r\n')).toHaveLength(2);
  });
});
