/**
 * Global error handling for the Express app.
 *
 * - Mongoose ValidationError / CastError and malformed JSON become 400s.
 * - Errors carrying status/statusCode keep it (4xx messages are shown).
 * - Everything else is a 500.
 * - Stack traces are only included outside production.
 */

const isProduction = () => process.env.NODE_ENV === 'production';

const formatValidationDetails = (err) =>
  Object.values(err.errors || {}).map((e) => ({
    field: e.path,
    message: e.message,
  }));

export const notFoundHandler = (req, res) => {
  res.status(404).json({
    success: false,
    error: `Route not found: ${req.method} ${req.originalUrl}`,
  });
};

// eslint-disable-next-line no-unused-vars
export const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  let status = 500;
  let message = 'Internal server error';
  let details;

  if (err?.name === 'ValidationError') {
    status = 400;
    message = 'Validation failed';
    details = formatValidationDetails(err);
  } else if (err?.name === 'CastError') {
    status = 400;
    message = `Invalid value for ${err.path}`;
  } else if (err?.type === 'entity.parse.failed') {
    status = 400;
    message = 'Malformed JSON in request body';
  } else {
    const explicitStatus = Number(err?.status || err?.statusCode);
    if (explicitStatus >= 400 && explicitStatus < 600) {
      status = explicitStatus;
    }
    if (status < 500 && err?.message) {
      message = err.message;
    } else if (!isProduction() && err?.message) {
      message = err.message;
    }
  }

  if (status >= 500 && process.env.NODE_ENV !== 'test') {
    console.error('[errorHandler]', err);
  }

  const body = { success: false, error: message };
  if (details && details.length > 0) {
    body.details = details;
  }
  if (!isProduction() && err?.stack) {
    body.stack = err.stack;
  }

  return res.status(status).json(body);
};
