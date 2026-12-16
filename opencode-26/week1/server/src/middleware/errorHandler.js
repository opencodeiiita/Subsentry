/** An error whose message is safe to show to the client. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.expose = true;
  }
}

/**
 * Error body used by every middleware. Gmail pages read `error`, subscription
 * pages read `message`, so both are sent.
 */
export const errorBody = (message, extra = {}) => ({
  success: false,
  error: message,
  message,
  ...extra,
});

/** Express 4 does not catch rejected promises, so pass them to the error handler. */
export const asyncHandler = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (error) {
    next(error);
  }
};

export const notFoundHandler = (_req, res) => {
  res.status(404).json(errorBody('Not found'));
};

const describe = (error) => {
  if (error?.name === 'ValidationError' && error.errors) {
    const errors = Object.entries(error.errors).map(([field, { name, message }]) => ({
      field,
      message: name === 'CastError' ? `Invalid value for ${field}` : message,
    }));
    return { status: 400, message: errors[0]?.message ?? 'Validation failed', extra: { errors } };
  }
  if (error?.name === 'CastError') {
    return { status: 400, message: `Invalid value for ${error.path}` };
  }
  if (error?.type === 'entity.parse.failed') {
    return { status: 400, message: 'Request body is not valid JSON' };
  }
  const status = error?.status ?? error?.statusCode;
  if (status >= 400 && status < 500 && error.expose) {
    return { status, message: error.message };
  }
  return { status: 500, message: 'Internal server error' };
};

/** Must be registered last. The four arguments are how Express recognises it. */
export const errorHandler = (error, req, res, next) => {
  if (res.headersSent) return next(error);

  const { status, message, extra = {} } = describe(error);
  if (status >= 500) {
    console.error(`[Error] ${req.method} ${req.path}:`, error);
    // Details help in local development. They are never sent unless NODE_ENV says so.
    if (process.env.NODE_ENV === 'development') extra.detail = error?.message;
  }
  return res.status(status).json(errorBody(message, extra));
};
