
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { verifyToken } from '@clerk/backend';
import attachUser from '../src/middleware/attachUser.js';

vi.mock('@clerk/backend', () => ({
  verifyToken: vi.fn(),
}));

describe('attachUser middleware', () => {
  let req;
  let res;
  let next;

  beforeEach(() => {
    vi.clearAllMocks();

    req = {
      headers: {},
    };

    res = {};
    next = vi.fn();
  });

  it('should continue without setting a user when token is missing', async () => {
    await attachUser(req, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it('should ignore x-user-id header', async () => {
    req.headers['x-user-id'] = 'fake-user-id';

    await attachUser(req, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it('should attach user ID from a verified Clerk token', async () => {
    process.env.CLERK_JWT_KEY = 'test-key';
    process.env.CLERK_ISSUER = 'https://example.clerk.accounts.dev';
    process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000';

    req.headers.authorization = 'Bearer valid-token';

    verifyToken.mockResolvedValue({
  sub: 'user_123',
});

    await attachUser(req, res, next);

    expect(verifyToken).toHaveBeenCalledOnce();
    expect(req.user).toEqual({ id: 'user_123' });
    expect(next).toHaveBeenCalledOnce();
  });

  it('should not attach a user when token verification fails', async () => {
    req.headers.authorization = 'Bearer invalid-token';

    verifyToken.mockRejectedValue(new Error('Invalid token'));

    await attachUser(req, res, next);

    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });
});
