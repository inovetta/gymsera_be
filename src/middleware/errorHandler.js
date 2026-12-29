const {
  UniqueConstraintError,
  ValidationError,
  ForeignKeyConstraintError,
  DatabaseError,
} = require('sequelize');

const { sendError } = require('../utils/response.utils');
const errorTracker = require('../utils/error-tracker');

/**
 * Global error handler middleware (spec §4.1).
 * Must be the LAST middleware registered in app.js (after all routes).
 *
 * Handles:
 *  - Sequelize errors (unique, validation, FK, generic DB)
 *  - JWT errors (JsonWebTokenError, TokenExpiredError)
 *  - Express HTTP errors (err.statusCode / err.status)
 *  - Unhandled 500s
 */
const errorHandler = (err, req, res, _next) => {
  // NEW-123: the error journal (written when a 5xx answer finishes) records what failed.
  res.locals.journalError = err;

  // ── Sequelize: duplicate entry ───────────────────────────────────────────────
  if (err instanceof UniqueConstraintError) {
    const field = err.errors[0]?.path || 'field';
    return sendError(res, 409, `A record with this ${field} already exists`, 'conflict', { field });
  }

  // ── Sequelize: model-level validation ────────────────────────────────────────
  if (err instanceof ValidationError) {
    const errorDetails = err.errors.map((e) => ({ field: e.path, message: e.message }));
    return sendError(res, 422, 'Validation failed', 'validation_error', { errors: errorDetails });
  }

  // ── Sequelize: foreign key violation ─────────────────────────────────────────
  if (err instanceof ForeignKeyConstraintError) {
    return sendError(res, 400, 'Referenced record does not exist', 'referenced_record_not_found');
  }

  // ── Sequelize: generic DB error ───────────────────────────────────────────────
  if (err instanceof DatabaseError) {
    const dbError = err.original || err.parent || {};
    const safeIdentifier = (value) => typeof value === 'string' && /^[A-Za-z0-9_]+$/.test(value) ? value : undefined;
    const safeSqlMessage = String(dbError.sqlMessage || '');
    const missingDefault = safeSqlMessage.match(/^Field '([A-Za-z0-9_]+)' doesn't have a default value$/);
    const invalidDate = safeSqlMessage.match(/^Incorrect date value: .* for column '([A-Za-z0-9_]+)' at row \d+$/);
    console.error('[DB Error]', {
      name: err.name,
      code: safeIdentifier(dbError.code),
      errno: Number.isInteger(dbError.errno) ? dbError.errno : undefined,
      sqlState: safeIdentifier(dbError.sqlState),
      table: safeIdentifier(dbError.table),
      column: safeIdentifier(dbError.column) || missingDefault?.[1] || invalidDate?.[1],
      reason: missingDefault ? 'missing_default' : invalidDate ? 'invalid_date' : 'database_error',
    });
    errorTracker.captureException(err, { req }); // OBS-02: never throws, inert without SENTRY_DSN
    const detail = process.env.NODE_ENV !== 'production'
      ? (err.original?.sqlMessage || err.original?.message || err.message)
      : null;
    return sendError(res, 500, 'A database error occurred', 'database_error', detail ? { detail } : null);
  }

  // ── JWT errors ────────────────────────────────────────────────────────────────
  if (err.name === 'JsonWebTokenError') {
    return sendError(res, 401, 'Invalid token', 'invalid_token');
  }

  if (err.name === 'TokenExpiredError') {
    return sendError(res, 401, 'Token has expired', 'token_expired');
  }

  // ── Express-validator errors (if thrown manually) ─────────────────────────────
  if (err.type === 'validation') {
    return sendError(res, 422, err.message || 'Validation failed', 'validation_error', { errors: err.errors });
  }

  // ── HTTP errors with explicit statusCode ──────────────────────────────────────
  const statusCode = err.statusCode || err.status || 500;
  const message = err.message || 'Internal server error';

  if (statusCode >= 500) {
    console.error(`[${new Date().toISOString()}] Unhandled error:`, err);
    errorTracker.captureException(err, { req }); // OBS-02
  }

  // A 429 raised in a service (OTP cooldown, per-email OTP cap) says when to retry (SEC-04).
  if (statusCode === 429 && Number.isFinite(err.retryAfter) && !res.headersSent) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retryAfter))));
  }

  const isV2 = req.headers['x-api-version'] === '2' || req.headers['accept-version'] === '2';
  if (!isV2 && !err.code) {
    return res.status(statusCode).json({
      success: false,
      message,
      ...(err.data && { data: err.data }),
    });
  }

  const defaultCode =
    statusCode === 404
      ? 'not_found'
      : statusCode === 403
      ? 'forbidden'
      : statusCode === 401
      ? 'unauthorized'
      : statusCode === 409
      ? 'conflict'
      : statusCode === 422
      ? 'validation_error'
      : statusCode === 429
      ? 'rate_limit_exceeded'
      : statusCode >= 500
      ? 'internal_error'
      : 'bad_request';

  const code = err.code || defaultCode;
  const details = err.details || err.data || (err.errors ? { errors: err.errors } : null);

  return sendError(res, statusCode, message, code, details);
};

module.exports = errorHandler;
