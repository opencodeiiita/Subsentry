import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptToken, encryptToken, getEncryptionKey, getPreviousKey } from '../src/config/gmail.config.js';
import * as gmail from '../src/config/gmail.config.js';
import request from 'supertest';
import app from '../src/app.js';
import { fetchTransactionalEmails } from '../src/services/emailFetcher.js';
import { GmailToken } from '../src/models/GmailToken.js';

const current = 'TOKEN_ENCRYPTION_KEY';
const previous = 'TOKEN_ENCRYPTION_KEY_PREVIOUS';
const key = () => randomBytes(32).toString('hex');

beforeEach(() => {
    vi.stubEnv(current, key());
    vi.stubEnv(previous, undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('Gmail token encryption', () => {
    it.each([
        ['', '', 'TOKEN_ENCRYPTION_KEY is required'],
        [key(), 'bad', 'TOKEN_ENCRYPTION_KEY_PREVIOUS must contain'],
    ])('rejects invalid startup configuration case %# before loading MongoDB', async (active, old, message) => {
        vi.resetModules();
        // Avoid registering Mongoose models twice when reloading the entry point.
        vi.doMock('../src/app.js', () => ({ default: app }));
        vi.stubEnv(current, active);
        vi.stubEnv(previous, old);
        vi.stubEnv('MONGO_URI', '');
        try {
            await expect(import('../src/server.js')).rejects.toThrow(message);
        } finally {
            vi.doUnmock('../src/app.js');
        }
    });

    it.each([null, undefined, 123, {}, 'a:b', 'a:b:c:d'])('rejects invalid input %#', input => {
        expect(() => decryptToken(input)).toThrow('Invalid encrypted token format');
    });

    it('validates IV and tag lengths and authenticates the IV and ciphertext', () => {
        const [iv, tag, data] = encryptToken('access').split(':');
        const flip = hex => (hex[0] === '0' ? '1' : '0') + hex.slice(1);
        for (const parts of [[iv.slice(2), tag, data], [iv, tag + '00', data]]) {
            expect(() => decryptToken(parts.join(':'))).toThrow('Invalid encrypted token format');
        }
        for (const parts of [[flip(iv), tag, data], [iv, tag, flip(data)]]) {
            expect(() => decryptToken(parts.join(':'))).toThrow('authentication tag');
        }
    });

    it('requires an independent key even with OAuth configured', () => {
        vi.stubEnv(current, undefined);
        vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-only');
        expect(() => encryptToken('test')).toThrow('TOKEN_ENCRYPTION_KEY is required');
    });

    it.each([key().slice(1), key() + 'a', key() + '00', 'z'.repeat(64), key() + 'zz'])(
        'rejects malformed key case %#', (invalid) => {
            vi.stubEnv(current, invalid);
            expect(() => getEncryptionKey()).toThrow('64 hex characters');
        }
    );

    it('permits blank previous keys but rejects malformed ones', () => {
        vi.stubEnv(previous, '');
        expect(getPreviousKey()).toBeNull();
        vi.stubEnv(previous, 'bad');
        expect(() => getPreviousKey()).toThrow(previous);
    });

    it('round-trips with a fresh IV and rejects modified tags', () => {
        const token = encryptToken('access');
        expect(decryptToken(token)).toBe('access');
        expect(encryptToken('access')).not.toBe(token);
        const [iv, tag, data] = token.split(':');
        const modified = (tag[0] === '0' ? '1' : '0') + tag.slice(1);
        expect(() => decryptToken([iv, modified, data].join(':'))).toThrow();
        expect(() => decryptToken(token + 'zz')).toThrow('Invalid encrypted token');
    });
});

describe('lazy rotation', () => {
    const setup = () => {
        const record = { _id: 'id', accessToken: encryptToken('access'), refreshToken: encryptToken('refresh') };
        vi.stubEnv(previous, process.env[current]);
        vi.stubEnv(current, key());
        const find = vi.spyOn(GmailToken, 'findOne').mockResolvedValue(record);
        const update = vi.spyOn(GmailToken, 'findOneAndUpdate').mockImplementation(
            async (matched, { $set }) => ({ ...matched, ...$set })
        );
        return { record, find, update };
    };

    it('migrates both legacy fields once and permits retiring the old key', async () => {
        const { record, find, update } = setup();
        expect(record.accessToken.split(':')).toHaveLength(3);
        expect(decryptToken(record.accessToken)).toBe('access');
        const saved = await GmailToken.findForUse('user');
        expect(update).toHaveBeenCalledWith(record, { $set: {
            accessToken: saved.accessToken, refreshToken: saved.refreshToken,
        } }, { new: true });
        find.mockResolvedValue(saved);
        await GmailToken.findForUse('user');
        expect(update).toHaveBeenCalledTimes(1);
        vi.stubEnv(previous, undefined);
        expect(() => decryptToken(record.accessToken)).toThrow();
        expect(decryptToken(saved.accessToken)).toBe('access');
        expect(decryptToken(saved.refreshToken)).toBe('refresh');
    });

    it('does not persist a partial migration when authentication fails', async () => {
        const { update } = setup();
        vi.stubEnv(previous, key());
        await expect(GmailToken.findForUse('user')).rejects.toThrow();
        expect(update).not.toHaveBeenCalled();
    });

    it('rewrites only a legacy refresh token', async () => {
        const { record, update } = setup();
        record.accessToken = encryptToken('current');
        const saved = await GmailToken.findForUse('user');
        expect(update.mock.calls[0][1]).toEqual({ $set: { refreshToken: saved.refreshToken } });
        vi.stubEnv(previous, undefined);
        expect(decryptToken(saved.refreshToken)).toBe('refresh');
        expect(saved.accessToken).toBe(record.accessToken);
    });

    it('leaves both fields untouched when the second field fails during backfill', async () => {
        const { record, update } = setup();
        const remove = vi.spyOn(GmailToken, 'deleteOne').mockResolvedValue({});
        record.refreshToken = null;
        await expect(GmailToken.findForUse('user')).rejects.toThrow('Invalid encrypted token format');
        expect(update).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });

    it('skips migration for missing records and disabled rotation', async () => {
        const { record, find, update } = setup();
        find.mockResolvedValueOnce(null);
        expect(await GmailToken.findForUse('user')).toBeNull();
        vi.stubEnv(previous, undefined);
        expect(await GmailToken.findForUse('user')).toBe(record);
        expect(update).not.toHaveBeenCalled();
    });

    it('retries a mixed-key record after a concurrent refresh', async () => {
        const { record, find, update } = setup();
        const newer = { ...record, accessToken: encryptToken('new') };
        find.mockResolvedValueOnce(record).mockResolvedValue(newer);
        update.mockResolvedValueOnce(null);
        const saved = await GmailToken.findForUse('user');
        expect(update).toHaveBeenCalledTimes(2);
        expect(update).toHaveBeenLastCalledWith(newer, {
            $set: { refreshToken: saved.refreshToken },
        }, { new: true });
        expect(saved.accessToken).toBe(newer.accessToken);
        vi.stubEnv(previous, undefined);
        expect(decryptToken(saved.refreshToken)).toBe('refresh');
    });

    it('bounds retries if other writers keep changing credentials', async () => {
        const { find, update, record } = setup();
        update.mockResolvedValue(null);
        expect(await GmailToken.findForUse('user')).toBe(record);
        expect(find).toHaveBeenCalledTimes(3);
        expect(update).toHaveBeenCalledTimes(2);
    });

    it('reloads after a concurrent reconnect', async () => {
        const { record, find, update } = setup();
        const newer = { ...record, accessToken: encryptToken('new'), refreshToken: encryptToken('new') };
        find.mockResolvedValueOnce(record).mockResolvedValue(newer);
        update.mockResolvedValueOnce(null);
        expect(await GmailToken.findForUse('user')).toBe(newer);
    });
});

describe('Gmail reconnect handling', () => {
    const setup = () => {
        const record = new GmailToken({
            userId: 'user', accessToken: encryptToken('access'), refreshToken: encryptToken('refresh'),
            expiresAt: new Date(Date.now() + 3600000),
        });
        vi.stubEnv(previous, process.env[current]);
        vi.stubEnv(current, key());
        const find = vi.spyOn(GmailToken, 'findOne').mockResolvedValue(record);
        const remove = vi.spyOn(GmailToken, 'deleteOne').mockResolvedValue({ deletedCount: 1 });
        return { record, find, remove };
    };

    it('returns disconnected status for a broken refresh token and guards concurrent logins', async () => {
        const { record, remove } = setup();
        record.refreshToken = null;
        const res = await request(app).get('/api/gmail/status').set('x-user-id', 'user');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ connected: false, message: expect.stringMatching(/reconnect/i) });
        expect(remove).toHaveBeenCalledWith({
            _id: record._id, accessToken: record.accessToken, refreshToken: null,
        });
    });

    it('asks for reconnection if neither key authenticates the token', async () => {
        const { remove } = setup();
        vi.stubEnv(previous, key());
        await expect(fetchTransactionalEmails('user')).rejects.toThrow('Please reconnect Gmail');
        expect(remove).toHaveBeenCalledTimes(1);
    });

    it.each([['get', 'emails'], ['post', 'parse'], ['post', 'save']])(
        '%s /api/gmail/%s returns a reconnect response', async (method, path) => {
            const { record, remove } = setup();
            record.accessToken = 'malformed';
            const req = request(app)[method]('/api/gmail/' + path).set('x-user-id', 'user');
            const res = await (method === 'post' ? req.send({}) : req);
            expect(res.status).toBe(400);
            expect(res.body.error).toMatch(/reconnect/i);
            expect(remove).toHaveBeenCalledTimes(1);
        }
    );

    it('handles a corrupt access token with rotation disabled', async () => {
        const { record, remove } = setup();
        vi.stubEnv(previous, undefined);
        record.accessToken = null;
        await expect(fetchTransactionalEmails('user')).rejects.toThrow('Please reconnect Gmail');
        expect(remove).toHaveBeenCalledTimes(1);
    });

    it.each([['invalid_grant', 200, 1], ['temporarily_unavailable', 500, 0]])(
        'handles expired-token refresh failure %s', async (code, status, deletes) => {
            const { record, remove } = setup();
            vi.stubEnv(previous, undefined);
            record.expiresAt = new Date(0);
            vi.spyOn(gmail, 'refreshAccessToken').mockRejectedValue({
                response: { data: { error: code } },
            });
            const res = await request(app).get('/api/gmail/status').set('x-user-id', 'user');
            expect(res.status).toBe(status);
            expect(remove).toHaveBeenCalledTimes(deletes);
            if (deletes) expect(res.body.connected).toBe(false);
        }
    );

    it('preserves credentials on database and key configuration errors', async () => {
        const { find, remove } = setup();
        find.mockRejectedValueOnce(new Error('database unavailable'));
        const res = await request(app).get('/api/gmail/status').set('x-user-id', 'user');
        expect(res.status).toBe(500);
        vi.stubEnv(previous, 'bad');
        await expect(fetchTransactionalEmails('user')).rejects.toThrow(previous);
        expect(remove).not.toHaveBeenCalled();
    });
});
