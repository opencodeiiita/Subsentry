
import { describe, it, expect, vi, beforeEach } from 'vitest';
import requireAuth from '../src/middleware/requireAuth.js';

describe('requireAuth middleware', () => {
  let req;
  let res;
  let next;

  beforeEach(() => {
    req = {};
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    next = vi.fn();
  });

  it('should return 401 when user is missing', () => {
    requireAuth(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      message: 'Unauthorized',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('should return 401 when user ID is missing', () => {
    req.user = {};

    requireAuth(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('should allow authenticated users', () => {
    req.user = { id: 'user_123' };

    requireAuth(req, res, next);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });
});
