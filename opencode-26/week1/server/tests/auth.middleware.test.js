import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { AlertRule } from '../src/models/AlertRule.js';

const issuer = 'https://issuer.example';
const party = 'https://app.example';
let pair;
beforeAll(async () => {
  pair = await generateKeyPair('RS256');
});

async function session(overrides = {}, signer = pair.privateKey) {
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(pair.publicKey));
  vi.stubEnv('CLERK_ISSUER', issuer);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', party);
  vi.stubEnv('CLERK_AUDIENCE', 'api');
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: 'alice', iss: issuer, azp: party, aud: 'api',
    nbf: now - 10, exp: now + 60, ...overrides })
    .setProtectedHeader({ alg: 'RS256' }).sign(signer);
}

afterEach(() => vi.unstubAllEnvs());

const get = (path, token) => {
  const req = request(app).get('/api/' + path).set('x-user-id', 'bob');
  return token ? req.set('Authorization', 'Bearer ' + token) : req;
};

describe('Clerk sessions', () => {
  it.each(['subscriptions', 'analytics/overview', 'alerts/rules', 'gmail/status'])(
    'rejects header-only and malformed credentials for %s', async path => {
      for (const token of [null, 'invalid']) {
        await get(path, token).expect(401, { message: 'Unauthorized' });
      }
    });

  it('rejects another signing key', async () => {
    const other = await generateKeyPair('RS256');
    await get('subscriptions', await session({}, other.privateKey)).expect(401);
  });

  it.each([
    { exp: Math.floor(Date.now() / 1000) - 1 }, { exp: undefined },
    { nbf: Math.floor(Date.now() / 1000) + 120 }, { iss: 'wrong' },
    { aud: 'other' }, { azp: 'other' }, { sub: '' },
  ])('rejects invalid claims %j', async claims => {
    await get('subscriptions', await session(claims)).expect(401);
  });

  it('uses only the signed subject across all three data sources', async () => {
    const token = await session();
    const find = vi.spyOn(Subscription, 'find').mockReturnValue({
      sort: () => ({ select: async () => [] }), lean: async () => [],
    });
    const aggregate = vi.spyOn(Subscription, 'aggregate').mockResolvedValue([]);
    const rules = vi.spyOn(AlertRule, 'findOne').mockResolvedValue(null);
    for (const path of ['subscriptions', 'analytics/overview', 'alerts/rules']) {
      await get(path + '?userId=bob', token).expect(200);
    }
    expect(find).toHaveBeenCalledTimes(2);
    for (const [filter] of find.mock.calls) expect(filter.userId).toBe('alice');
    expect(aggregate).toHaveBeenCalledTimes(2);
    for (const [pipeline] of aggregate.mock.calls) expect(pipeline[0].$match.userId).toBe('alice');
    expect(rules).toHaveBeenCalledWith({ userId: 'alice' });
  });

  it('lets the public callback handle denial', async () => {
    await request(app).get('/api/gmail/callback?error=access_denied').expect(302);
  });
});
