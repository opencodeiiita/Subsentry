export function requireAuth(req, res, next) {
  if (req.authError) {
    return res.status(401).json({
      error: {
        code: req.authError.code || 'UNAUTHORIZED',
        message: req.authError.message || 'Authentication failed.',
      },
    });
  }

  const userId = req.user?.id || req.auth?.userId;
  if (!userId) {
    return res.status(401).json({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required.',
      },
    });
  }

  return next();
}

export default requireAuth;