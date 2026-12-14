import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test, beforeEach, afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import {
    decryptToken, encryptToken, rotateGmailTokens, validateEncryptionKeys,
} from '../src/config/gmail.config.js';

mongoose.plugin(rotateGmailTokens);
const { GmailToken } = await import('../src/models/GmailToken.js');
const newKey = () => randomBytes(32).toString('hex');
const originalEnv = process.env;

beforeEach(() => {
    process.env = { ...originalEnv, TOKEN_ENCRYPTION_KEY: newKey() };
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
});
afterEach(() => { process.env = originalEnv; });

test('startup fails before database initialization without a key', () => {
    const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
    const result = spawnSync(process.execPath, [server], {
        env: { ...process.env, TOKEN_ENCRYPTION_KEY: '', MONGO_URI: '' },
        encoding: 'utf8', timeout: 30000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TOKEN_ENCRYPTION_KEY must contain exactly 64 hex characters/);
});

test('missing key cannot fall back to the OAuth secret or previous key', () => {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    process.env.GOOGLE_CLIENT_SECRET = newKey();
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = newKey();
    assert.throws(validateEncryptionKeys, /TOKEN_ENCRYPTION_KEY/);
    assert.throws(() => encryptToken('token'), /TOKEN_ENCRYPTION_KEY/);
});

test('rejects short, long, odd-length, non-hex and trailing junk keys', () => {
    const key = newKey();
    for (const bad of [key.slice(2), key + '00', key + 'f', 'x' + key.slice(1), key + 'zz', key + ' ']) {
        process.env.TOKEN_ENCRYPTION_KEY = bad;
        assert.throws(validateEncryptionKeys, /TOKEN_ENCRYPTION_KEY/);
    }
});

test('optional previous key must also be valid hex when set', () => {
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = '';
    assert.doesNotThrow(validateEncryptionKeys);
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = 'z'.repeat(64);
    assert.throws(validateEncryptionKeys, /TOKEN_ENCRYPTION_KEY_PREVIOUS/);
});

test('AES-GCM round trip uses a fresh IV for each encryption', () => {
    process.env.TOKEN_ENCRYPTION_KEY = newKey().toUpperCase();
    const token = 'refresh-token';
    const first = encryptToken(token);
    assert.notEqual(first.split(':')[0], encryptToken(token).split(':')[0]);
    assert.equal(decryptToken(first), token);
});

test('legacy ciphertext needs its original key and new writes use only the current key', () => {
    const previous = process.env.TOKEN_ENCRYPTION_KEY;
    const legacy = encryptToken('old');
    assert.equal(legacy.split(':').length, 3);
    process.env.TOKEN_ENCRYPTION_KEY = newKey();
    assert.throws(() => decryptToken(legacy));
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previous;
    assert.equal(decryptToken(legacy), 'old');
    const current = encryptToken('new');
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    assert.equal(decryptToken(current), 'new');
});

test('malformed ciphertext and truncated or altered tags fail authentication', () => {
    const [iv, tag, data] = encryptToken('secret').split(':');
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = newKey();
    const changed = (tag[0] === '0' ? '1' : '0') + tag.slice(1);
    for (const parts of [[iv, tag], [iv, tag.slice(0, 24), data], [iv, changed, data],
        [iv, tag, data + 'zz'], [iv, tag, data, 'extra']]) {
        assert.throws(() => decryptToken(parts.join(':')));
    }
});

// Run actual Mongoose query middleware with only database I/O replaced.
function mockStorage(t, record) {
    t.mock.method(GmailToken.collection, 'findOne', (_filter, _options, done) => {
        done(null, { ...record });
    });
    return t.mock.method(GmailToken.collection, 'updateOne', (filter, update, _options, done) => {
        assert.deepEqual(filter, {
            _id: record._id, accessToken: record.accessToken, refreshToken: record.refreshToken,
        });
        Object.assign(record, update.$set);
        done(null, { matchedCount: 1, modifiedCount: 1 });
    });
}

for (const mixed of [false, true]) {
    test(mixed ? 'rotation preserves a freshly updated access token' :
        'first read migrates both stored tokens and subsequent reads do not rewrite them', async t => {
        const record = {
            _id: new mongoose.Types.ObjectId(),
            accessToken: encryptToken('access'),
            refreshToken: encryptToken('refresh'),
        };
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = process.env.TOKEN_ENCRYPTION_KEY;
        process.env.TOKEN_ENCRYPTION_KEY = newKey();
        if (mixed) record.accessToken = encryptToken('access');
        const before = record.accessToken;
        const write = mockStorage(t, record);
        await GmailToken.findOne({ _id: record._id });
        assert.equal(write.mock.callCount(), 1);
        if (mixed) assert.equal(record.accessToken, before);
        await GmailToken.findOne({ _id: record._id });
        assert.equal(write.mock.callCount(), 1);
        delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
        assert.equal(decryptToken(record.accessToken), 'access');
        assert.equal(decryptToken(record.refreshToken), 'refresh');
    });
}

test('a damaged second token prevents a partial migration', async t => {
    const record = {
        _id: new mongoose.Types.ObjectId(),
        accessToken: encryptToken('access'),
        refreshToken: 'damaged',
    };
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = process.env.TOKEN_ENCRYPTION_KEY;
    process.env.TOKEN_ENCRYPTION_KEY = newKey();
    const write = mockStorage(t, record);
    await assert.rejects(GmailToken.findOne({ _id: record._id }).exec(), /Invalid encrypted token/);
    assert.equal(write.mock.callCount(), 0);
});
