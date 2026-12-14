const requireAuth = (req, res, next) => {
  if (!req.user || typeof req.user.id !== 'string' || !req.user.id.trim()) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Authentication required',
    });
  }

  return next();
};

export default requireAuth;
