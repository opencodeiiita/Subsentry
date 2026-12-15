import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
    decryptToken, encryptToken, rotateStoredTokens, validateEncryptionKeys,
} from '../src/config/gmail.config.js';

const current = 'TOKEN_ENCRYPTION_KEY';
const previous = current + '_PREVIOUS';
const generate = () => randomBytes(32).toString('hex');

beforeEach(() => {
    vi.stubEnv(current, generate());
    vi.stubEnv(previous, '');
});
afterEach(() => vi.unstubAllEnvs());

it.each([undefined, '', 'f'.repeat(63), 'f'.repeat(65), 'z'.repeat(64)])(
    'rejects invalid key configuration %#', value => {
        vi.stubEnv(current, value);
        vi.stubEnv('GOOGLE_CLIENT_SECRET', 'unrelated');
        expect(validateEncryptionKeys).toThrow(current);
        expect(() => encryptToken('data')).toThrow(current);
    }
);

it('rejects malformed previous keys', () => {
    vi.stubEnv(previous, 'bad');
    expect(validateEncryptionKeys).toThrow(previous);
});

it('uses fresh IVs and authenticates ciphertext', () => {
    const value = encryptToken('test');
    expect(decryptToken(value)).toBe('test');
    expect(encryptToken('test')).not.toBe(value);
    expect(() => decryptToken(value + 'ff')).toThrow();
    expect(() => decryptToken(value + 'x')).toThrow();
});

it('rewrites both legacy fields once and survives key retirement', async () => {
    const updateOne = vi.fn().mockResolvedValue({ matchedCount: 1 });
    const record = {
        _id: 'id', constructor: { updateOne },
        accessToken: encryptToken('access'), refreshToken: encryptToken('refresh'),
    };
    vi.stubEnv(previous, process.env[current]);
    vi.stubEnv(current, generate());
    expect(decryptToken(record.accessToken)).toBe('access');
    await rotateStoredTokens(record);
    const [filter, { $set }] = updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: 'id', accessToken: record.accessToken, refreshToken: record.refreshToken });
    await rotateStoredTokens({ ...record, ...$set });
    expect(updateOne).toHaveBeenCalledTimes(1);
    vi.stubEnv(previous, '');
    expect(decryptToken($set.accessToken)).toBe('access');
    expect(decryptToken($set.refreshToken)).toBe('refresh');
    expect(() => decryptToken(record.accessToken)).toThrow();
});

it('never overwrites a concurrent refresh', async () => {
    const accessToken = encryptToken('old');
    vi.stubEnv(previous, process.env[current]);
    vi.stubEnv(current, generate());
    const updateOne = vi.fn().mockResolvedValue({ matchedCount: 0 });
    await expect(rotateStoredTokens({
        _id: 'id', accessToken, refreshToken: encryptToken('new'), constructor: { updateOne },
    })).rejects.toThrow('Retry');
});
