import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { SignJWT } from 'jose';

import attachUser from '../src/middleware/attachUser.js';
import requireAuth from '../src/middleware/requireAuth.js';

const { privateKey: clerkPrivateKey, publicKey: clerkPublicKey } =
  crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: attackerPrivateKey } =
  crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

const clerkPublicPem = clerkPublicKey.export({ type: 'spki', format: 'pem' }).toString();

const ISSUER = 'https://clerk.subsentry.example';

const signToken = async (claims, key = clerkPrivateKey, exp = '5m') => {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuedAt()
    .setIssuer(ISSUER)
    .setExpirationTime(exp)
    .sign(key);
};

const runAuthChain = async (headers = {}) => {
  const req = { headers };
  let statusCode = 200;
  let jsonBody = null;
  let reachedHandler = false;

  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      jsonBody = body;
      return this;
    },
  };

  await attachUser(req, res, () => {});
  requireAuth(req, res, () => {
    reachedHandler = true;
  });

  return { req, statusCode, jsonBody, reachedHandler };
};

const savedEnv = {};

beforeEach(() => {
  savedEnv.CLERK_JWT_KEY = process.env.CLERK_JWT_KEY;
  savedEnv.CLERK_ISSUER = process.env.CLERK_ISSUER;
  savedEnv.CLERK_AUTHORIZED_PARTIES = process.env.CLERK_AUTHORIZED_PARTIES;
  process.env.CLERK_JWT_KEY = clerkPublicPem;
  process.env.CLERK_ISSUER = ISSUER;
  delete process.env.CLERK_AUTHORIZED_PARTIES;
});

afterEach(() => {
  for (const key of ['CLERK_JWT_KEY', 'CLERK_ISSUER', 'CLERK_AUTHORIZED_PARTIES']) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
});

describe('Cryptographic Clerk JWT Verification & Anti-Spoofing', () => {
  it('accepts a valid cryptographically signed Clerk JWT and populates req.user.id', async () => {
    const token = await signToken({ sub: 'user_alice', sid: 'sess_123' });
    const result = await runAuthChain({ authorization: `Bearer ${token}` });

    assert.equal(result.reachedHandler, true);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.req.user, { id: 'user_alice', sessionId: 'sess_123' });
  });

  it('rejects a forged JWT signed with a different key with 401', async () => {
    const forged = await signToken({ sub: 'user_admin' }, attackerPrivateKey);
    const result = await runAuthChain({ authorization: `Bearer ${forged}` });

    assert.equal(result.reachedHandler, false);
    assert.equal(result.statusCode, 401);
    assert.equal(result.req.user, undefined);
    assert.equal(result.jsonBody.code, 'UNAUTHORIZED');
  });

  it('rejects an expired JWT with 401', async () => {
    const expired = await new SignJWT({ sub: 'user_alice' })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(ISSUER)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 120)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(clerkPrivateKey);

    const result = await runAuthChain({ authorization: `Bearer ${expired}` });
    assert.equal(result.reachedHandler, false);
    assert.equal(result.statusCode, 401);
    assert.equal(result.jsonBody.message, 'Token expired');
  });

  it('rejects malformed Bearer tokens without falling back to raw token string', async () => {
    const result = await runAuthChain({ authorization: 'Bearer not-a-real-jwt' });
    assert.equal(result.reachedHandler, false);
    assert.equal(result.statusCode, 401);
    assert.equal(result.req.user, undefined);
  });

  it('completely ignores x-user-id header when Authorization is missing', async () => {
    const result = await runAuthChain({ 'x-user-id': 'user_victim' });
    assert.equal(result.reachedHandler, false);
    assert.equal(result.statusCode, 401);
    assert.equal(result.req.user, undefined);
  });

  it('rejects invalid Bearer token even when a valid-looking x-user-id header is present', async () => {
    const result = await runAuthChain({
      authorization: 'Bearer invalid.jwt.token',
      'x-user-id': 'user_victim',
    });
    assert.equal(result.reachedHandler, false);
    assert.equal(result.statusCode, 401);
    assert.equal(result.req.user, undefined);
  });

  it('prevents cross-user access: Alice JWT cannot impersonate Bob via x-user-id', async () => {
    const aliceToken = await signToken({ sub: 'user_alice' });
    const result = await runAuthChain({
      authorization: `Bearer ${aliceToken}`,
      'x-user-id': 'user_bob',
    });

    assert.equal(result.reachedHandler, true);
    assert.equal(result.req.user.id, 'user_alice');
    assert.notEqual(result.req.user.id, 'user_bob');
  });

  it('allows public routes (no requireAuth) to proceed without a Bearer token', async () => {
    const req = { headers: {} };
    let calledNext = false;
    await attachUser(req, {}, () => {
      calledNext = true;
    });
    assert.equal(calledNext, true);
    assert.equal(req.user, undefined);
  });
});
