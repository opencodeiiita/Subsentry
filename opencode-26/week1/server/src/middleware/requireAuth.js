const requireAuth = (req, res, next) => {
  if (!req.user || !req.user.id) {
    return res.status(401).json({
      error: 'Unauthorized',
      code: req.authError?.code || 'UNAUTHORIZED',
      message: req.authError?.message || 'Unauthorized: valid Bearer token required',
    });
  }

  return next();
};

export default requireAuth;
