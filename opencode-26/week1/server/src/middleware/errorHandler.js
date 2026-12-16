export class AppError extends Error {
  constructor(message, { statusCode = 500, code = 'INTERNAL_SERVER_ERROR', details = null } = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace?.(this, this.constructor);
  }
}

export const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

export const normalizeError = (err) => {
  if (!err || typeof err !== 'object') {
    return {
      statusCode: 500,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal server error',
      details: null,
      isOperational: false,
    };
  }

  // Malformed JSON request payload from express.json()
  if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err)) {
    return {
      statusCode: 400,
      code: 'INVALID_JSON',
      message: 'Malformed JSON in request body',
      details: null,
      isOperational: true,
    };
  }

  // Request body exceeds configured size limit
  if (err.type === 'entity.too.large' || err.status === 413) {
    return {
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request payload exceeds the maximum allowed size',
      details: null,
      isOperational: true,
    };
  }

  // Mongoose ValidationError -> 400 with per-field details
  if (err.name === 'ValidationError' && err.errors && typeof err.errors === 'object') {
    const details = Object.values(err.errors).map((item) => ({
      field: item.path || 'unknown',
      message: item.message || 'Invalid value',
      kind: item.kind || 'validation',
    }));

    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: details[0]?.message || 'Validation failed',
      details,
      isOperational: true,
    };
  }

  // Mongoose CastError (e.g. malformed ObjectId or invalid typed field) -> 400
  if (err.name === 'CastError') {
    const field = err.path || 'id';
    return {
      statusCode: 400,
      code: 'INVALID_ID',
      message: `Invalid value for field "${field}"`,
      details: [{ field, message: `Invalid ${err.kind || 'value'}` }],
      isOperational: true,
    };
  }

  // MongoDB duplicate key error -> 409
  if (err.code === 11000) {
    const duplicateFields = err.keyValue ? Object.keys(err.keyValue) : [];
    const fieldLabel = duplicateFields.length > 0 ? duplicateFields.join(', ') : 'resource';
    return {
      statusCode: 409,
      code: 'DUPLICATE_RESOURCE',
      message: `Duplicate value for ${fieldLabel}`,
      details: duplicateFields.length > 0 ? { fields: duplicateFields } : null,
      isOperational: true,
    };
  }

  // Explicit operational AppError or HTTP-status-bearing error
  if (err.isOperational || (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500)) {
    return {
      statusCode: err.statusCode || 400,
      code: err.code || 'REQUEST_ERROR',
      message: err.message || 'Request failed',
      details: err.details ?? null,
      isOperational: true,
    };
  }

  return {
    statusCode: 500,
    code: 'INTERNAL_SERVER_ERROR',
    message: err.message || 'Internal server error',
    details: null,
    isOperational: false,
  };
};

export const notFoundHandler = (req, res) => {
  res.status(404).json({
    success: false,
    error: {
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found`,
    },
  });
};

export const errorHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const normalized = normalizeError(err);
  const isProduction = process.env.NODE_ENV === 'production';

  const errorPayload = {
    code: normalized.code,
    message:
      isProduction && !normalized.isOperational
        ? 'Internal server error'
        : normalized.message,
  };

  if (normalized.details !== null && normalized.details !== undefined) {
    errorPayload.details = normalized.details;
  }

  if (!isProduction && err?.stack) {
    errorPayload.stack = err.stack;
  }

  return res.status(normalized.statusCode).json({
    success: false,
    error: errorPayload,
  });
};

export default errorHandler;
