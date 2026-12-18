import { STATUS_CODES } from 'node:http';
import mongoose from 'mongoose';

export default function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  let status = err.statusCode ?? err.status;
  if (!Number.isInteger(status) || status < 400 || status > 599) status = 500;

  let error = STATUS_CODES[status] || 'Request failed';
  if (err instanceof mongoose.Error.ValidationError) {
    status = 400;
    error = 'Validation failed';
  } else if (err instanceof mongoose.Error.CastError) {
    status = 400;
    error = 'Invalid value';
  } else if (err.type === 'entity.parse.failed') {
    status = 400;
    error = 'Invalid JSON';
  }

  res.status(status).json({ success: false, error });
}
