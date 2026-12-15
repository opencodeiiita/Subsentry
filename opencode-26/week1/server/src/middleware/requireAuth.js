const requireAuth = (req, res, next) => {
  if (
    typeof req.user?.id !== 'string' ||
    !req.user.id.trim()
  ) {
    return res.status(401).json({
      message: 'Unauthorized',
    });
  }

  return next();
};

export default requireAuth;
