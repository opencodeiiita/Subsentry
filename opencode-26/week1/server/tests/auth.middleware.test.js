import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import attachUser from '../src/middleware/attachUser.js';
import requireAuth from '../src/middleware/requireAuth.js';

let privateKeyPem;
let publicKeyPem;
let otherPrivateKeyPem;

const ORIGINAL_JWT_KEY = process.env.CLERK_JWT_KEY;
const ORIGINAL_SECRET_KEY = process.env.CLERK_SECRET_KEY;
const ORIGINAL_ISSUER = process.env.CLERK_JWT_ISSUER;

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signRs256Jwt(payload, signingKeyPem) {
  const header = base64UrlEncode(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD222AAA' })
  );
  const body = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), signingKeyPem);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function createTestApp() {
  const app = express();
  app.use(attachUser);
  app.get('/', (_req, res) => res.status(200).send('SubSentry API running'));
  app.get('/api/protected', requireAuth, (req, res) => {
    res.status(200).json({ userId: req.user.id });
  });
  return app;
}

beforeAll(() => {
  const primary = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  privateKeyPem = primary.privateKey;
  publicKeyPem = primary.publicKey;

  const secondary = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  otherPrivateKeyPem = secondary.privateKey;
});

afterEach(() => {
  process.env.CLERK_JWT_KEY = ORIGINAL_JWT_KEY;
  process.env.CLERK_SECRET_KEY = ORIGINAL_SECRET_KEY;
  process.env.CLERK_JWT_ISSUER = ORIGINAL_ISSUER;
});

describe('Clerk JWT verification & anti-spoofing middleware', () => {
  it('allows valid cryptographically signed JWTs and sets req.user.id from sub', async () => {
    process.env.CLERK_JWT_KEY = publicKeyPem;
    process.env.CLERK_JWT_ISSUER = 'https://clerk.example.com';

    const now = Math.floor(Date.now() / 1000);
    const token = signRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'https://clerk.example.com',
        iat: now - 10,
        nbf: now - 10,
        exp: now + 300,
      },
      privateKeyPem
    );

    const app = createTestApp();
    const res = await request(app)
      .get('/api/protected')
      .set('Authorization', `Bearer ${token}`)
      .set('x-user-id', 'user_bob');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: 'user_alice' });
  });

  it('rejects forged signatures with 401', async () => {
    process.env.CLERK_JWT_KEY = publicKeyPem;
    const now = Math.floor(Date.now() / 1000);
    const forgedToken = signRs256Jwt(
      { sub: 'user_admin', iat: now - 10, exp: now + 300 },
      otherPrivateKeyPem
    );

    const app = createTestApp();
    const res = await request(app)
      .get('/api/protected')
      .set('Authorization', `Bearer ${forgedToken}`);

    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/Invalid or expired/i);
  });

  it('rejects expired JWTs beyond clock skew with 401', async () => {
    process.env.CLERK_JWT_KEY = publicKeyPem;
    const now = Math.floor(Date.now() / 1000);
    const expiredToken = signRs256Jwt(
      { sub: 'user_alice', iat: now - 600, exp: now - 60 },
      privateKeyPem
    );

    const app = createTestApp();
    const res = await request(app)
      .get('/api/protected')
      .set('Authorization', `Bearer ${expiredToken}`);

    expect(res.status).toBe(401);
  });

  it('rejects malformed Bearer tokens and ignores x-user-id spoofing', async () => {
    process.env.CLERK_JWT_KEY = publicKeyPem;
    const app = createTestApp();

    const spoofOnly = await request(app)
      .get('/api/protected')
      .set('x-user-id', 'user_victim');
    expect(spoofOnly.status).toBe(401);

    const badBearerPlusSpoof = await request(app)
      .get('/api/protected')
      .set('Authorization', 'Bearer not.a.valid.jwt')
      .set('x-user-id', 'user_victim');
    expect(badBearerPlusSpoof.status).toBe(401);
  });

  it('keeps public healthcheck GET / accessible without a Bearer token', async () => {
    process.env.CLERK_JWT_KEY = publicKeyPem;
    const app = createTestApp();
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
  });
});
