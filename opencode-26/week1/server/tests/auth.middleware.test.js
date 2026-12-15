import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import express from 'express';

import attachUser from '../src/middleware/attachUser.js';
import requireAuth from '../src/middleware/requireAuth.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
});

const { privateKey: unrelatedKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
});

const issuer = 'https:' + '//test.example.com';
const origin = 'http:' + '//localhost:3000';

const jwtKey = publicKey.export({
    type: 'spki',
    format: 'pem',
});

const encode = value =>
    Buffer.from(JSON.stringify(value)).toString('base64url');

function createToken(claims = {}, signingKey = privateKey) {
    const now = Math.floor(Date.now() / 1000);

    const header = encode({
        alg: 'RS256',
        typ: 'JWT',
        kid: 'test-key',
        cat: 'cl_B7d4PD111AAA',
    });

    const payload = encode({
        sub: 'user_test_a',
        sid: 'sess_test_a',
        v: 2,
        iss: issuer,
        azp: origin,
        iat: now,
        nbf: now - 1,
        exp: now + 60,
        ...claims,
    });

    const message = `${header}.${payload}`;

    const signature = sign(
        'RSA-SHA256',
        Buffer.from(message),
        signingKey
    ).toString('base64url');

    return `${message}.${signature}`;
}

const envNames = [
    'CLERK_JWT_KEY',
    'CLERK_SECRET_KEY',
    'CLERK_ISSUER',
    'CLERK_AUTHORIZED_PARTIES',
    'CLERK_AUDIENCE',
];

const originalEnv = Object.fromEntries(
    envNames.map(name => [name, process.env[name]])
);

let server;
let baseUrl;

before(async () => {
    const app = express();

    app.use(attachUser);

    app.get('/protected', requireAuth, (req, res) => {
        res.json({ userId: req.user.id });
    });

    app.get('/', (_, res) => {
        res.status(200).send('Healthy');
    });

    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', resolve);
    });

    baseUrl = 'http:' + '//127.0.0.1:' + server.address().port;
});

beforeEach(() => {
    process.env.CLERK_JWT_KEY = jwtKey;
    process.env.CLERK_ISSUER = issuer;
    process.env.CLERK_AUTHORIZED_PARTIES = origin;

    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_AUDIENCE;
});

after(async () => {
    for (const name of envNames) {
        if (originalEnv[name] === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = originalEnv[name];
        }
    }

    await new Promise(resolve => server.close(resolve));
});

async function request(token, headers = {}) {
    return fetch(`${baseUrl}/protected`, {
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...headers,
        },
    });
}

async function assertUnauthorized(response) {
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), {
        message: 'Unauthorized',
    });
}

test('accepts a correctly signed JWT', async () => {
    const response = await request(createToken());

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        userId: 'user_test_a',
    });
});

test('rejects JWT signed by an untrusted key', async () => {
    await assertUnauthorized(
        await request(createToken({}, unrelatedKey))
    );
});

test('rejects expired JWT', async () => {
    await assertUnauthorized(
        await request(createToken({
            exp: Math.floor(Date.now() / 1000) - 60,
        }))
    );
});

test('rejects recently expired JWT despite clock skew', async () => {
    await assertUnauthorized(
        await request(createToken({
            exp: Math.floor(Date.now() / 1000) - 1,
        }))
    );
});

test('rejects future not-before claim', async () => {
    await assertUnauthorized(
        await request(createToken({
            nbf: Math.floor(Date.now() / 1000) + 60,
        }))
    );
});

test('accepts small not-before clock skew', async () => {
    const response = await request(createToken({
        nbf: Math.floor(Date.now() / 1000) + 2,
    }));

    assert.equal(response.status, 200);
});

test('rejects incorrect issuer', async () => {
    await assertUnauthorized(
        await request(createToken({
            iss: 'https:' + '//untrusted.example.com',
        }))
    );
});

test('rejects unauthorized frontend origin', async () => {
    await assertUnauthorized(
        await request(createToken({
            azp: 'https:' + '//untrusted.example.com',
        }))
    );
});

test('rejects incorrect configured audience', async () => {
    process.env.CLERK_AUDIENCE = 'subsentry-api';

    await assertUnauthorized(
        await request(createToken({
            aud: 'another-api',
        }))
    );
});

test('accepts correct configured audience', async () => {
    process.env.CLERK_AUDIENCE = 'subsentry-api';

    const response = await request(createToken({
        aud: 'subsentry-api',
    }));

    assert.equal(response.status, 200);
});

test('rejects malformed bearer token', async () => {
    await assertUnauthorized(
        await request('invalid-token')
    );
});

test('rejects missing token', async () => {
    await assertUnauthorized(await request());
});

test('rejects x-user-id without JWT', async () => {
    await assertUnauthorized(
        await request(null, {
            'x-user-id': 'user_test_b',
        })
    );
});

test('rejects invalid JWT with x-user-id header', async () => {
    await assertUnauthorized(
        await request('invalid-token', {
            'x-user-id': 'user_test_b',
        })
    );
});

test('ignores x-user-id when JWT is valid', async () => {
    const response = await request(createToken(), {
        'x-user-id': 'user_test_b',
    });

    assert.equal(response.status, 200);

    assert.deepEqual(await response.json(), {
        userId: 'user_test_a',
    });
});

test('rejects JWT without subject', async () => {
    await assertUnauthorized(
        await request(createToken({ sub: '' }))
    );
});

test('fails closed when verification keys are missing', async () => {
    delete process.env.CLERK_JWT_KEY;

    await assertUnauthorized(
        await request(createToken())
    );
});

test('public healthcheck remains accessible', async () => {
    const response = await fetch(baseUrl);

    assert.equal(response.status, 200);
});

// Integration tests against the actual application.
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { AlertRule } from '../src/models/AlertRule.js';

let integrationServer;
let integrationUrl;

before(async () => {
    await new Promise(resolve => {
        integrationServer = app.listen(0, '127.0.0.1', resolve);
    });

    integrationUrl =
        'http:' + '//127.0.0.1:' +
        integrationServer.address().port;
});

after(async () => {
    await new Promise(resolve => integrationServer.close(resolve));
});

async function apiRequest(path, token, options = {}) {
    return fetch(integrationUrl + path, {
        ...options,
        headers: {
            ...(token ? {
                Authorization: `Bearer ${token}`,
            } : {}),
            ...options.headers,
        },
    });
}

test('actual protected routes reject missing or spoofed identity', async () => {
    const routes = [
        '/api/subscriptions',
        '/api/analytics/overview',
        '/api/alerts/rules',
        '/api/alerts/upcoming',
        '/api/gmail/status',
    ];

    for (const path of routes) {
        await assertUnauthorized(
            await apiRequest(path)
        );

        await assertUnauthorized(
            await apiRequest(path, 'invalid-token', {
                headers: {
                    'x-user-id': 'user_test_b',
                },
            })
        );
    }
});

test('subscriptions are scoped to verified user', async t => {
    const records = [
        {
            userId: 'user_test_a',
            name: 'User A subscription',
            amount: 100,
            billingCycle: 'monthly',
        },
        {
            userId: 'user_test_b',
            name: 'User B subscription',
            amount: 999,
            billingCycle: 'monthly',
        },
    ];

    const find = t.mock.method(Subscription, 'find', filter => ({
        sort: () => ({
            select: async () =>
                records.filter(row => row.userId === filter.userId),
        }),
    }));

    const response = await apiRequest(
        '/api/subscriptions?userId=user_test_b',
        createToken(),
        {
            headers: {
                'x-user-id': 'user_test_b',
            },
        }
    );

    assert.equal(response.status, 200);

    const body = await response.json();

    assert.equal(body.data.length, 1);
    assert.equal(body.data[0].userId, 'user_test_a');

    assert.deepEqual(find.mock.calls[0].arguments[0], {
        userId: 'user_test_a',
    });

    const responseB = await apiRequest(
        '/api/subscriptions',
        createToken({ sub: 'user_test_b' })
    );

    assert.equal(responseB.status, 200);
    const bodyB = await responseB.json();

    assert.equal(bodyB.data.length, 1);
    assert.equal(bodyB.data[0].userId, 'user_test_b');
});

test('cannot update another users subscription', async t => {
    const foreignId = '507f1f77bcf86cd799439011';

    const findOne = t.mock.method(
        Subscription,
        'findOne',
        async filter => {
            assert.equal(filter.userId, 'user_test_a');
            assert.equal(filter._id, foreignId);
            return null;
        }
    );

    const response = await apiRequest(
        '/api/subscriptions/' + foreignId,
        createToken(),
        {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'x-user-id': 'user_test_b',
            },
            body: JSON.stringify({
                userId: 'user_test_b',
                name: 'Unauthorized change',
            }),
        }
    );

    assert.equal(response.status, 404);
    assert.equal(findOne.mock.callCount(), 1);
});

test('cannot delete another users subscription', async t => {
    const foreignId = '507f1f77bcf86cd799439011';

    const remove = t.mock.method(
        Subscription,
        'findOneAndDelete',
        async filter => {
            assert.equal(filter.userId, 'user_test_a');
            assert.equal(filter._id, foreignId);
            return null;
        }
    );

    const response = await apiRequest(
        '/api/subscriptions/' + foreignId,
        createToken(),
        {
            method: 'DELETE',
            headers: {
                'x-user-id': 'user_test_b',
            },
        }
    );

    assert.equal(response.status, 404);
    assert.equal(remove.mock.callCount(), 1);
});

test('analytics queries use verified identity only', async t => {
    const aggregate = t.mock.method(
        Subscription,
        'aggregate',
        async pipeline => {
            assert.equal(
                pipeline[0].$match.userId,
                'user_test_a'
            );

            return [];
        }
    );

    const find = t.mock.method(
        Subscription,
        'find',
        filter => {
            assert.equal(filter.userId, 'user_test_a');

            return {
                lean: async () => [],
            };
        }
    );

    const response = await apiRequest(
        '/api/analytics/overview?userId=user_test_b',
        createToken(),
        {
            headers: {
                'x-user-id': 'user_test_b',
            },
        }
    );

    assert.equal(response.status, 200);
    assert.equal(aggregate.mock.callCount(), 2);
    assert.equal(find.mock.callCount(), 1);

    const body = await response.json();
    assert.equal(body.overview.monthlySpend, 0);
});

test('alert rules are scoped to verified user', async t => {
    const findOne = t.mock.method(
        AlertRule,
        'findOne',
        async filter => ({
            userId: filter.userId,
            daysBefore: 3,
            enabled: true,
        })
    );

    const response = await apiRequest(
        '/api/alerts/rules?userId=user_test_b',
        createToken(),
        {
            headers: {
                'x-user-id': 'user_test_b',
            },
        }
    );

    assert.equal(response.status, 200);

    const body = await response.json();
    assert.equal(body.userId, 'user_test_a');

    assert.deepEqual(
        findOne.mock.calls[0].arguments[0],
        { userId: 'user_test_a' }
    );
});

test('alert updates cannot target another user', async t => {
    const update = t.mock.method(
        AlertRule,
        'findOneAndUpdate',
        async (filter, changes) => ({
            userId: filter.userId,
            ...changes.$set,
        })
    );

    const response = await apiRequest(
        '/api/alerts/rules',
        createToken(),
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-user-id': 'user_test_b',
            },
            body: JSON.stringify({
                userId: 'user_test_b',
                daysBefore: 5,
                enabled: true,
            }),
        }
    );

    assert.equal(response.status, 200);

    const body = await response.json();
    assert.equal(body.userId, 'user_test_a');

    assert.deepEqual(
        update.mock.calls[0].arguments[0],
        { userId: 'user_test_a' }
    );
});

test('upcoming alerts are scoped to verified user', async t => {
    t.mock.method(AlertRule, 'findOne', async filter => {
        assert.equal(filter.userId, 'user_test_a');
        return { daysBefore: 3, enabled: true };
    });

    const find = t.mock.method(Subscription, 'find', filter => {
        assert.equal(filter.userId, 'user_test_a');

        return {
            sort: async () => [],
        };
    });

    const response = await apiRequest(
        '/api/alerts/upcoming?userId=user_test_b',
        createToken(),
        {
            headers: {
                'x-user-id': 'user_test_b',
            },
        }
    );

    assert.equal(response.status, 200);
    assert.equal(find.mock.callCount(), 1);
});

test('actual public healthcheck remains accessible', async () => {
    const response = await apiRequest('/');

    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'SubSentry API running');
});

test('OAuth callback is not blocked by bearer authentication', async () => {
    const response = await apiRequest(
        '/api/gmail/callback?error=access_denied',
        null,
        { redirect: 'manual' }
    );

    assert.notEqual(response.status, 401);
    assert.notEqual(response.status, 404);
    assert.ok(response.status < 500);
});
