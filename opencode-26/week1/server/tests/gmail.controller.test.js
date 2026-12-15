
import {
    describe,
    it,
    expect,
    vi,
    beforeEach,
    afterEach,
} from 'vitest';

const mocks = vi.hoisted(() => ({
    generateAuthUrl: vi.fn(),
    generateState: vi.fn(),
    exchangeCodeForTokens: vi.fn(),
    getUserEmail: vi.fn(),
    refreshAccessToken: vi.fn(),
    encryptToken: vi.fn(),
    decryptToken: vi.fn(),
    findOneAndUpdate: vi.fn(),
    fetchTransactionalEmails: vi.fn(),
    parseEmails: vi.fn(),
    parseAndGroupByService: vi.fn(),
    saveEmailSubscriptions: vi.fn(),
    saveCandidates: vi.fn(),
}));

vi.mock('../src/config/gmail.config.js', () => ({
    generateAuthUrl: mocks.generateAuthUrl,
    generateState: mocks.generateState,
    exchangeCodeForTokens: mocks.exchangeCodeForTokens,
    getUserEmail: mocks.getUserEmail,
    refreshAccessToken: mocks.refreshAccessToken,
    encryptToken: mocks.encryptToken,
    decryptToken: mocks.decryptToken,
}));

vi.mock('../src/models/GmailToken.js', () => ({
    GmailToken: {
        findOneAndUpdate: mocks.findOneAndUpdate,
    },
}));

vi.mock('../src/services/emailFetcher.js', () => ({
    fetchTransactionalEmails: mocks.fetchTransactionalEmails,
}));

vi.mock('../src/services/emailParser.js', () => ({
    parseEmails: mocks.parseEmails,
    parseAndGroupByService: mocks.parseAndGroupByService,
}));

vi.mock('../src/services/subscriptionSaver.js', () => ({
    saveEmailSubscriptions: mocks.saveEmailSubscriptions,
    saveCandidates: mocks.saveCandidates,
}));

import {
    initiateAuth,
    handleCallback,
} from '../src/controllers/gmail.controller.js';

let stateCounter = 0;

function createResponse() {
    return {
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
        redirect: vi.fn().mockReturnThis(),
    };
}

async function createOAuthState() {
    const state = `test-state-${++stateCounter}`;

    mocks.generateState.mockReturnValueOnce(state);

    const req = {
        user: { id: 'user_test_123' },
    };

    const res = createResponse();

    await initiateAuth(req, res);

    expect(res.json).toHaveBeenCalled();

    return state;
}

describe('Gmail OAuth callback security', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));

        vi.clearAllMocks();

        mocks.generateAuthUrl.mockReturnValue(
            'https://accounts.google.com/o/oauth2/auth'
        );
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('should reject callback without state', async () => {
        const res = createResponse();

        await handleCallback(
            { query: { code: 'test-code' } },
            res
        );

        expect(res.redirect).toHaveBeenCalledWith(
            expect.stringContaining('message=missing_params')
        );
    });

    it('should reject an invalid OAuth state', async () => {
        const res = createResponse();

        await handleCallback(
            {
                query: {
                    code: 'test-code',
                    state: 'unknown-state',
                },
            },
            res
        );

        expect(res.redirect).toHaveBeenCalledWith(
            expect.stringContaining('message=invalid_state')
        );
    });

    it('should reject an expired OAuth state', async () => {
        const state = await createOAuthState();

        vi.setSystemTime(
            new Date('2026-12-15T10:11:00Z')
        );

        const res = createResponse();

        await handleCallback(
            {
                query: {
                    code: 'test-code',
                    state,
                },
            },
            res
        );

        expect(res.redirect).toHaveBeenCalledWith(
            expect.stringContaining('message=expired_state')
        );

        expect(mocks.exchangeCodeForTokens).not.toHaveBeenCalled();
    });

    it('should handle access_denied after validating state', async () => {
        const state = await createOAuthState();
        const res = createResponse();

        await handleCallback(
            {
                query: {
                    state,
                    error: 'access_denied',
                },
            },
            res
        );

        expect(res.redirect).toHaveBeenCalledWith(
            expect.stringContaining('gmail=denied')
        );

        expect(mocks.exchangeCodeForTokens).not.toHaveBeenCalled();
    });

    it('should reject replayed OAuth state', async () => {
        const state = await createOAuthState();

        const firstResponse = createResponse();

        await handleCallback(
            {
                query: {
                    state,
                    error: 'access_denied',
                },
            },
            firstResponse
        );

        const secondResponse = createResponse();

        await handleCallback(
            {
                query: {
                    state,
                    code: 'test-code',
                },
            },
            secondResponse
        );

        expect(secondResponse.redirect).toHaveBeenCalledWith(
            expect.stringContaining('message=invalid_state')
        );

        expect(mocks.exchangeCodeForTokens).not.toHaveBeenCalled();
    });
});
