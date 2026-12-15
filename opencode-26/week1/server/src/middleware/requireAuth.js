/**
 * Rejects the request unless attachUser verified a Bearer token.
 * The body is the same for every failure. The reason is in the standard
 * WWW-Authenticate header (RFC 6750); a missing token gets no error code.
 */
const requireAuth = (req, res, next) => {
  if (!req.user || !req.user.id) {
    const challenge = req.authError
      ? `Bearer error="invalid_token", error_description="${req.authError}"`
      : 'Bearer';

    return res
      .status(401)
      .set('WWW-Authenticate', challenge)
      .json({ message: 'Unauthorized' });
  }

  return next();
};

export default requireAuth;
