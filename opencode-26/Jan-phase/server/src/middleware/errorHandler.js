import mongoose from 'mongoose';

const isProduction = () => process.env.NODE_ENV === 'production';

const send = (res, status, code, message, extra) =>
  res.status(status).json({ success: false, error: { code, message, ...extra } });

const logServerError = (req, status, err) => {
  const error = {
    name: err?.name || 'Error',
    message: err?.message || 'Internal server error',
  };
  if (!isProduction() && err?.stack) error.stack = err.stack;

  console.error(
    JSON.stringify({
      level: 'error',
      msg: 'request failed',
      requestId: req.id || null,
      method: req.method,
      path: req.route?.path || req.path,
      statusCode: status,
      error,
    })
  );
};

/** Unknown routes get JSON instead of Express's default HTML page. */
export const notFoundHandler = (req, res) => {
  send(res, 404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found.`);
};

/**
 * Last middleware in the chain. Turns any thrown or forwarded error into
 * `{ success: false, error: { code, message } }` and never leaks a stack trace in production.
 */
// Express recognises error handlers by their four arguments, so `_next` must stay.
// eslint-disable-next-line no-unused-vars
export const errorHandler = (err, req, res, _next) => {
  if (res.headersSent) {
    return req.socket.destroy();
  }

  if (err instanceof mongoose.Error.ValidationError) {
    const fields = Object.values(err.errors).map((e) => ({ field: e.path, message: e.message }));
    return send(res, 400, 'VALIDATION_ERROR', 'Some fields are invalid.', { fields });
  }

  if (err instanceof mongoose.Error.CastError) {
    return send(res, 400, 'INVALID_ID', `Invalid value for ${err.path}.`);
  }

  // Malformed JSON body (thrown by express.json()).
  if (err.type === 'entity.parse.failed') {
    return send(res, 400, 'INVALID_JSON', 'Request body is not valid JSON.');
  }

  if (err.type === 'entity.too.large') {
    return send(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.');
  }

  if (err.message === 'Not allowed by CORS') {
    return send(res, 403, 'CORS_FORBIDDEN', 'This origin is not allowed.');
  }

  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;

  if (status >= 500) {
    logServerError(req, status, err);
  }

  // Client errors keep their message; server errors hide internals in production.
  const message =
    status < 500 || !isProduction() ? err.message || 'Something went wrong.' : 'Something went wrong. Please try again later.';
  const extra = isProduction() ? undefined : { stack: err.stack };

  return send(res, status, status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR', message, extra);
};

/**
 * Express 4 does not catch errors from async handlers: a rejected promise leaves the
 * request hanging. Wrap every route handler of a router so both thrown errors and
 * rejected promises reach `errorHandler`.
 */
export const forwardAsyncErrors = (router) => {
  for (const layer of router.stack) {
    if (layer.route) {
      for (const routeLayer of layer.route.stack) {
        const handler = routeLayer.handle;
        routeLayer.handle = function forwardErrors(req, res, next) {
          try {
            const result = handler.call(this, req, res, next);
            if (result && typeof result.catch === 'function') {
              result.catch(next);
            }
          } catch (err) {
            next(err);
          }
        };
      }
    } else if (layer.handle?.stack) {
      forwardAsyncErrors(layer.handle);
    }
  }
  return router;
};
