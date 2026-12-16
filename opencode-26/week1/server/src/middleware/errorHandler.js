export class AppError extends Error {
  constructor(message, statusCode = 500, code = 'INTERNAL_SERVER_ERROR', details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = statusCode >= 400 && statusCode < 500;
  }
}

export const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

export const notFoundHandler = (req, _res, next) => {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404, 'NOT_FOUND'));
};

function normalizeError(err) {
  if (err?.name === 'ValidationError') {
    const details = Object.values(err.errors || {}).map((item) => ({
      field: item.path || 'unknown',
      message: item.message || 'Invalid value',
    }));
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      error: 'Validation failed',
      ...(details.length > 0 ? { details } : {}),
    };
  }

  if (err?.name === 'CastError') {
    return {
      statusCode: 400,
      code: 'INVALID_ID',
      error: `Invalid ${err.path || 'parameter'} format`,
    };
  }

  if (err?.code === 11000) {
    return {
      statusCode: 409,
      code: 'DUPLICATE_RESOURCE',
      error: 'Duplicate resource value',
    };
  }

  if (
    err?.type === 'entity.parse.failed' ||
    (err instanceof SyntaxError && (err?.status === 400 || err?.statusCode === 400) && 'body' in err)
  ) {
    return {
      statusCode: 400,
      code: 'INVALID_JSON',
      error: 'Malformed JSON request body',
    };
  }

  if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
    return {
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'Request payload exceeds allowed size limit',
    };
  }

  const candidateStatus = Number(err?.statusCode ?? err?.status);
  if (
    err?.isOperational ||
    (Number.isInteger(candidateStatus) && candidateStatus >= 400 && candidateStatus < 500)
  ) {
    return {
      statusCode: candidateStatus || 400,
      code: err?.code || 'REQUEST_ERROR',
      error: err?.message || 'Request failed',
      ...(err?.details ? { details: err.details } : {}),
    };
  }

  return {
    statusCode: 500,
    code: 'INTERNAL_SERVER_ERROR',
    error: 'Internal server error',
    isUnexpected: true,
  };
}

export const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const isProd = process.env.NODE_ENV === 'production';
  const normalized = normalizeError(err);

  if (normalized.isUnexpected) {
    console.error('[ErrorHandler]', {
      method: req.method,
      path: req.originalUrl,
      message: err?.message,
      ...(isProd ? {} : { stack: err?.stack }),
    });
  }

  const payload = {
    success: false,
    error: normalized.error,
    message: normalized.error,
    code: normalized.code,
  };

  if (normalized.details) {
    payload.details = normalized.details;
  } else if (normalized.isUnexpected && !isProd && err?.message) {
    payload.details = err.message;
  }

  return res.status(normalized.statusCode).json(payload);
};
