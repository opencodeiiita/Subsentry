import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportSPKI, SignJWT } from 'jose';
import attachUser from '../src/middleware/attachUser.js';
import requireAuth from '../src/middleware/requireAuth.js';

const ISSUER = 'https://clerk.test';
const ENV_KEYS = [
    'CLERK_JWT_KEY',
    'CLERK_ISSUER',
    'CLERK_JWKS_URL',
    'CLERK_AUTHORIZED_PARTIES',
];

let privateKey, publicKey, publicKeyPem, attackerKey;
let savedEnv = {};

const mockRes = () => {
    const res = {
        code: 200,
        body: null,
        status(c) { res.code = c; return res; },
        json(o) { res.body = o; return res; },
    };
    return res;
};

const run = async (headers) => {
    const req = { headers };
    const res = mockRes();
    let nextCalled = false;
    await attachUser(req, res, () => { nextCalled = true; });
    return { req, res, nextCalled };
};

const sign = (sub, { key = privateKey, exp = '5m', iss = ISSUER } = {}) =>
    new SignJWT({})
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuer(iss)
        .setSubject(sub)
        .setIssuedAt()
        .setExpirationTime(exp)
        .sign(key);

const configureClerk = () => {
    process.env.CLERK_JWT_KEY = publicKeyPem;
    process.env.CLERK_ISSUER = ISSUER;
    delete process.env.CLERK_JWKS_URL;
    delete process.env.CLERK_AUTHORIZED_PARTIES;
};

before(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    const kp = await generateKeyPair('RS256');
    privateKey = kp.privateKey;
    publicKey = kp.publicKey;
    publicKeyPem = await exportSPKI(publicKey);
    attackerKey = (await generateKeyPair('RS256')).privateKey;
    configureClerk();
});

afterEach(() => {
    configureClerk();
});

test('valid Clerk JWT populates req.user with token subject', async () => {
    const token = await sign('user_a');
    const { req, res, nextCalled } = await run({ authorization: `Bearer ${token}` });
    assert.equal(nextCalled, true);
    assert.equal(res.code, 200);
    assert.equal(req.user.id, 'user_a');
});

test('a second user token resolves only to its own subject', async () => {
    const token = await sign('user_b');
    const { req } = await run({ authorization: `Bearer ${token}` });
    assert.equal(req.user.id, 'user_b');
    assert.notEqual(req.user.id, 'user_a');
});

test('forged signature (attacker key claiming user_a) is rejected with 401', async () => {
    const forged = await sign('user_a', { key: attackerKey });
    const { req, res, nextCalled } = await run({ authorization: `Bearer ${forged}` });
    assert.equal(nextCalled, false);
    assert.equal(res.code, 401);
    assert.equal(res.body.message, 'Unauthorized');
    assert.equal(req.user, null);
});

test('expired token is rejected with 401', async () => {
    const token = await sign('user_a', { exp: '-10m' });
    const { res, nextCalled } = await run({ authorization: `Bearer ${token}` });
    assert.equal(nextCalled, false);
    assert.equal(res.code, 401);
});

test('malformed token is rejected with 401', async () => {
    for (const bad of ['not-a-jwt', 'a.b.c', 'Bearer x.y.z']) {
        const { res, nextCalled } = await run({ authorization: `Bearer ${bad}` });
        assert.equal(nextCalled, false, bad);
        assert.equal(res.code, 401, bad);
    }
});

test('x-user-id alone cannot authenticate; requireAuth still returns 401', async () => {
    const { req, nextCalled } = await run({ 'x-user-id': 'user_a' });
    assert.equal(nextCalled, true);
    assert.equal(req.user, null);

    const res = mockRes();
    let next2 = false;
    requireAuth(req, res, () => { next2 = true; });
    assert.equal(next2, false);
    assert.equal(res.code, 401);
});

test('invalid Bearer plus spoofed x-user-id is rejected with 401', async () => {
    const { res, nextCalled } = await run({
        authorization: 'Bearer garbage.token.here',
        'x-user-id': 'user_a',
    });
    assert.equal(nextCalled, false);
    assert.equal(res.code, 401);
});

test('token with wrong issuer is rejected', async () => {
    const token = await sign('user_a', { iss: 'https://evil.example.com' });
    const { res } = await run({ authorization: `Bearer ${token}` });
    assert.equal(res.code, 401);
});

test('missing Clerk configuration fails closed with 401', async () => {
    delete process.env.CLERK_JWT_KEY;
    delete process.env.CLERK_ISSUER;
    delete process.env.CLERK_JWKS_URL;
    const token = await sign('user_a');
    const { res } = await run({ authorization: `Bearer ${token}` });
    assert.equal(res.code, 401);
});
