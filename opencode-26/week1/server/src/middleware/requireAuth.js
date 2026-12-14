/**
 * requireAuth
 *
 * Use after attachUser. Rejects requests without a verified Clerk session token.
 * The body keeps the existing `{ message: 'Unauthorized' }` shape; when a token was
 * sent but rejected, the reason goes in the standard WWW-Authenticate header (RFC 6750).
 */
const requireAuth = (req, res, next) => {
  if (!req.user || !req.user.id) {
    const challenge = req.authError
      ? `Bearer error="invalid_token", error_description="${req.authError}"`
      : 'Bearer';
    res.set('WWW-Authenticate', challenge);
    return res.status(401).json({ message: 'Unauthorized' });
  }

  return next();
};

export default requireAuth;
