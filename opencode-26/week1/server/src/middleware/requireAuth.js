const requireAuth = (req, res, next) => {
  if (!req.user || typeof req.user.id !== 'string' || req.user.id.length === 0) {
    return res.status(401).json({ message: 'Unauthorized' });
  }

  return next();
};

export default requireAuth;
