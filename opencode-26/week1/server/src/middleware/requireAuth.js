/**
 * Rejects the request unless attachUser verified a Bearer token.
 * Error shape is the same for every failure: { message, error }.
 */
const requireAuth = (req, res, next) => {
  if (!req.user || !req.user.id) {
    return res.status(401).json({
      message: 'Unauthorized',
      error: req.authError || 'missing_token',
    });
  }

  return next();
};

export default requireAuth;
