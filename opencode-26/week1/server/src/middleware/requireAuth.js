const requireAuth = (req, res, next) => {
  if (req.authError || !req.user || !req.user.id) {
    return res.status(401).json({
      message: req.authError || 'Unauthorized',
    });
  }

  return next();
};

export default requireAuth;
