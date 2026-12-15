
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import attachUser from '../src/middleware/attachUser.js';
import { verifyToken } from '@clerk/backend';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

const issuer = 'https://example.clerk.accounts.dev';
const authorizedParty = 'http://localhost:3000';

const publicKeyPem = publicKey.export({
  type: 'spki',
  format: 'pem',
});

function createToken(payload, key = privateKey) {
  const header = Buffer.from(
    JSON.stringify({
      alg: 'RS256',
      typ: 'JWT',
      cat: 'cl_B7d4PD111AAA',
    })
  ).toString('base64url');

  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');

  const unsignedToken = `${header}.${body}`;

  const signature = sign(
    'RSA-SHA256',
    Buffer.from(unsignedToken),
    key
  ).toString('base64url');

  return `${unsignedToken}.${signature}`;
}

function createPayload(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);

  return {
    sub: 'user_test_123',
    iss: issuer,
    azp: authorizedParty,
    sid: 'sess_test_123',
    v: 2,
    jti: 'test-jwt-id-123',
    iat: now,
    nbf: now - 1,
    exp: now + 300,
    ...overrides,
  };
}

describe('attachUser - Real Clerk JWT verification', () => {
  let req;
  let res;
  let next;

  beforeAll(() => {
    process.env.CLERK_JWT_KEY = publicKeyPem;
    process.env.CLERK_ISSUER = issuer;
    process.env.CLERK_AUTHORIZED_PARTIES = authorizedParty;
  });

  beforeEach(() => {
    req = { headers: {} };

    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };

    next = vi.fn();
  });

  it('should attach user from a valid signed JWT', async () => {
    const token = createToken(createPayload());

    // Direct Clerk SDK diagnostic
    const verification = await verifyToken(token, {
      jwtKey: publicKeyPem,
      issuer,
      authorizedParties: [authorizedParty],
    });

    console.log('Complete verification result:');
console.dir(verification, { depth: 5 });
console.log('Result keys:', Object.keys(verification ?? {}));

    req.headers.authorization = `Bearer ${token}`;

    await attachUser(req, res, next);

    expect(req.user).toEqual({ id: 'user_test_123' });
    expect(next).toHaveBeenCalledOnce();
  });

  it('should reject a token with a tampered signature', async () => {
    const token = createToken(createPayload());
    const tamperedToken = `${token.slice(0, -5)}abcde`;

    req.headers.authorization = `Bearer ${tamperedToken}`;

    await attachUser(req, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('should reject a token with an incorrect issuer', async () => {
    const token = createToken(
      createPayload({ iss: 'https://wrong-issuer.example.com' })
    );

    req.headers.authorization = `Bearer ${token}`;

    await attachUser(req, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('should reject an expired token', async () => {
    const token = createToken(
      createPayload({ exp: Math.floor(Date.now() / 1000) - 60 })
    );

    req.headers.authorization = `Bearer ${token}`;

    await attachUser(req, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('should ignore x-user-id header', async () => {
    req.headers['x-user-id'] = 'fake-user-id';

    await attachUser(req, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });
});
