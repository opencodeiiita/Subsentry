import test, { beforeEach } from 'node:test';
import assert from 'node:assert';
import { encryptToken, decryptToken, needsReencryption } from '../src/config/gmail.config.js';

const OLD_KEY = 'b'.repeat(64);
const NEW_KEY = 'a'.repeat(64);

beforeEach(() => {
    process.env.TOKEN_ENCRYPTION_KEY = NEW_KEY;
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
});

const encryptWithOldKey = (text) => {
    process.env.TOKEN_ENCRYPTION_KEY = OLD_KEY;
    const encrypted = encryptToken(text);
    process.env.TOKEN_ENCRYPTION_KEY = NEW_KEY;
    return encrypted;
};

test('encrypt then decrypt returns the same token', () => {
    assert.strictEqual(decryptToken(encryptToken('hi')), 'hi');
});

test('token from previous key still decrypts', () => {
    const old = encryptWithOldKey('hi');
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = OLD_KEY;
    assert.strictEqual(decryptToken(old), 'hi');
});

test('old token fails without previous key', () => {
    const old = encryptWithOldKey('hi');
    assert.throws(() => decryptToken(old));
});

test('re-encryption is needed only for old tokens', () => {
    const old = encryptWithOldKey('hi');
    assert.strictEqual(needsReencryption(old), true);
    assert.strictEqual(needsReencryption(encryptToken('hi')), false);
});

test('missing or malformed key is rejected', () => {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    assert.throws(() => encryptToken('hi'), /is not set/);

    process.env.TOKEN_ENCRYPTION_KEY = 'abc';
    assert.throws(() => encryptToken('hi'), /64 characters/);

    process.env.TOKEN_ENCRYPTION_KEY = 'z'.repeat(64);
    assert.throws(() => encryptToken('hi'), /non hex/);
});