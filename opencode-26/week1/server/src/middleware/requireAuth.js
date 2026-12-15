const requireAuth = (req, res, next) => {
  if (!req.user || !req.user.id) {
    const payload = { message: 'Unauthorized' };
    if (req.authError?.code) {
      payload.code = req.authError.code;
    }
    return res.status(401).json(payload);
  }

  return next();
};

export default requireAuth;
