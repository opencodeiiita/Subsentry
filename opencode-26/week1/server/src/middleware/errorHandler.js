export class AppError extends Error {
  constructor(message, statusCode = 500, code = 'INTERNAL_SERVER_ERROR', details = undefined) {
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

export const notFoundHandler = (req, res) => {
  res.status(404).json({
    success: false,
    error: `Route not found: ${req.method} ${req.originalUrl}`,
    code: 'NOT_FOUND',
  });
};

const normalizeError = (err) => {
  // 1. Malformed JSON payload from express.json()
  if (
    err?.type === 'entity.parse.failed' ||
    (err instanceof SyntaxError && err.status === 400 && 'body' in err)
  ) {
    return {
      statusCode: 400,
      code: 'INVALID_JSON',
      message: 'Malformed JSON in request body',
      isOperational: true,
    };
  }

  // 2. Oversized request payload
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return {
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request payload exceeds allowed size limit',
      isOperational: true,
    };
  }

  // 3. Mongoose ValidationError
  if (err?.name === 'ValidationError') {
    const details = Object.values(err.errors || {}).map((item) => ({
      field: item.path || 'unknown',
      message: item.message || 'Invalid value',
    }));

    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message:
        details.length > 0
          ? `Validation failed: ${details.map((d) => `${d.field}: ${d.message}`).join('; ')}`
          : 'Validation failed',
      details,
      isOperational: true,
    };
  }

  // 4. Mongoose CastError (e.g., invalid ObjectId or type cast)
  if (err?.name === 'CastError') {
    const field = err.path || 'parameter';
    return {
      statusCode: 400,
      code: 'INVALID_INPUT',
      message: `Invalid value for ${field}`,
      details: [{ field, message: `Expected valid ${err.kind || 'value'}` }],
      isOperational: true,
    };
  }

  // 5. MongoDB duplicate key error
  if (err?.code === 11000) {
    const fields = Object.keys(err.keyValue || err.keyPattern || {});
    return {
      statusCode: 409,
      code: 'DUPLICATE_KEY',
      message:
        fields.length > 0
          ? `Duplicate value for field(s): ${fields.join(', ')}`
          : 'Duplicate record already exists',
      isOperational: true,
    };
  }

  // 6. Explicit operational / HTTP errors (e.g., AppError, CORS errors)
  const rawStatus = Number(err?.statusCode || err?.status);
  if (Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600) {
    return {
      statusCode: rawStatus,
      code: err.code || (rawStatus >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST'),
      message: err.message || 'Request failed',
      details: err.details,
      isOperational: Boolean(err.isOperational || rawStatus < 500),
    };
  }

  // 7. Fallback for unexpected internal errors
  return {
    statusCode: 500,
    code: 'INTERNAL_SERVER_ERROR',
    message: err?.message || 'Internal server error',
    isOperational: false,
  };
};

export const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const isProduction = process.env.NODE_ENV === 'production';
  const normalized = normalizeError(err);

  const clientMessage =
    isProduction && normalized.statusCode >= 500 && !normalized.isOperational
      ? 'Internal server error'
      : normalized.message;

  const responseBody = {
    success: false,
    error: clientMessage,
    code: normalized.code,
  };

  if (normalized.details) {
    responseBody.details = normalized.details;
  }

  if (!isProduction && err?.stack) {
    responseBody.stack = err.stack;
  }

  if (process.env.NODE_ENV !== 'test') {
    console.error(`[Error ${normalized.statusCode}] ${req.method} ${req.originalUrl}:`, err);
  }

  return res.status(normalized.statusCode).json(responseBody);
};