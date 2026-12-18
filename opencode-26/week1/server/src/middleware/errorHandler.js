export class AppError extends Error {
  constructor(message, statusCode = 500, code = 'INTERNAL_SERVER_ERROR', details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

export const notFoundHandler = (req, _res, next) => {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404, 'NOT_FOUND'));
};

function formatMongooseValidationError(err) {
  const rawErrors = err?.errors && typeof err.errors === 'object' ? Object.values(err.errors) : [];
  return rawErrors.map((item) => ({
    field: item?.path || 'unknown',
    message: item?.message || 'Invalid value',
  }));
}

export const errorHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const isProduction = process.env.NODE_ENV === 'production';

  let statusCode = 500;
  let code = 'INTERNAL_SERVER_ERROR';
  let message = 'Internal server error';
  let details;

  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400 && 'body' in err)) {
    statusCode = 400;
    code = 'INVALID_JSON';
    message = 'Malformed JSON request body.';
  } else if (err?.type === 'entity.too.large') {
    statusCode = 413;
    code = 'PAYLOAD_TOO_LARGE';
    message = 'Request payload exceeds allowed size limit.';
  } else if (err?.name === 'ValidationError') {
    statusCode = 400;
    code = 'VALIDATION_ERROR';
    message = 'Request validation failed.';
    details = formatMongooseValidationError(err);
  } else if (err?.name === 'CastError') {
    statusCode = 400;
    code = 'INVALID_ID';
    message = `Invalid ${err.path || 'identifier'} format.`;
  } else if (err?.code === 11000) {
    statusCode = 409;
    code = 'DUPLICATE_RESOURCE';
    message = 'A record with the provided unique value already exists.';
  } else if (err?.code === 'CORS_ORIGIN_DENIED') {
    statusCode = 403;
    code = 'CORS_ORIGIN_DENIED';
    message = 'Origin is not allowed by CORS policy.';
  } else if (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600) {
    statusCode = err.statusCode;
    code = err.code || (statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR');
    message = statusCode >= 500 && isProduction ? 'Internal server error' : (err.message || message);
    if (!isProduction && err.details !== undefined) {
      details = err.details;
    } else if (statusCode < 500 && err.details !== undefined) {
      details = err.details;
    }
  } else if (typeof err?.status === 'number' && err.status >= 400 && err.status < 600) {
    statusCode = err.status;
    code = err.code || (statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR');
    message = statusCode >= 500 && isProduction ? 'Internal server error' : (err.message || message);
  } else if (!isProduction && err?.message) {
    message = err.message;
  }

  if (statusCode >= 500) {
    console.error(`[ErrorHandler] ${statusCode} ${code}: ${err?.message || 'Unexpected error'}`);
  }

  const payload = {
    success: false,
    error: message,
    message,
    code,
  };

  if (details !== undefined) {
    payload.details = details;
  }

  return res.status(statusCode).json(payload);
};
