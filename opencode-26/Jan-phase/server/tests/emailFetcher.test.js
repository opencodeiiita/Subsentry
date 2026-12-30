import { beforeEach, describe, expect, it, vi } from 'vitest';

const gmailTokenMock = vi.hoisted(() => ({
  findOne: vi.fn(),
  updateOne: vi.fn(),
}));

const gmailConfigMock = vi.hoisted(() => ({
  searchEmails: vi.fn(),
  getEmailMetadata: vi.fn(),
  refreshAccessToken: vi.fn(),
  encryptToken: vi.fn((token) => `enc:${token}`),
  reencryptIfNeeded: vi.fn((token) => ({
    plaintext: token.replace(/^enc:/, ''),
    rotated: false,
    encryptedToken: token,
  })),
}));

vi.mock('../src/models/GmailToken.js', () => ({ GmailToken: gmailTokenMock }));
vi.mock('../src/models/IgnoredEmail.js', () => ({ IgnoredEmail: { distinct: vi.fn() } }));
vi.mock('../src/models/SubscriptionCandidate.js', () => ({ SubscriptionCandidate: { distinct: vi.fn() } }));
vi.mock('../src/config/gmail.config.js', () => gmailConfigMock);

import { fetchTransactionalEmails } from '../src/services/emailFetcher.js';
import { GmailReconnectError } from '../src/services/gmailRetry.js';

describe('emailFetcher defaults and missing refreshed token handling', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    gmailConfigMock.encryptToken.mockImplementation((token) => `enc:${token}`);
    gmailConfigMock.reencryptIfNeeded.mockImplementation((token) => ({
      plaintext: token.replace(/^enc:/, ''),
      rotated: false,
      encryptedToken: token,
    }));
  });

  it('uses default maxResults of 20 when omitted', async () => {
    gmailTokenMock.findOne.mockResolvedValue({
      _id: 'tok-1',
      accessToken: 'enc:access-valid',
      refreshToken: 'enc:refresh-valid',
      expiresAt: new Date(Date.now() + 3_600_000),
      needsReconnect: false,
      isModified: () => false,
      save: vi.fn(),
    });
    gmailConfigMock.searchEmails.mockResolvedValue({
      messages: [],
      nextPageToken: null,
      resultSizeEstimate: 0,
    });

    const result = await fetchTransactionalEmails('user-1');

    expect(gmailConfigMock.searchEmails).toHaveBeenCalledWith(
      'access-valid',
      expect.any(String),
      20,
      null,
    );
    expect(result.scannedCount).toBe(0);
    expect(result.message).toBe('No subscription-related emails found');
  });

  it('marks connection for reconnect and throws GmailReconnectError when refresh returns no access_token', async () => {
    gmailTokenMock.findOne.mockResolvedValue({
      _id: 'tok-2',
      accessToken: 'enc:access-expired',
      refreshToken: 'enc:refresh-old',
      expiresAt: new Date(0),
      needsReconnect: false,
      isModified: () => false,
      save: vi.fn(),
    });
    gmailTokenMock.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    gmailConfigMock.refreshAccessToken.mockResolvedValue({});

    await expect(fetchTransactionalEmails('user-2')).rejects.toBeInstanceOf(GmailReconnectError);
    expect(gmailTokenMock.updateOne).toHaveBeenCalledWith(
      { _id: 'tok-2', refreshToken: 'enc:refresh-old' },
      { needsReconnect: true },
    );
  });
});
