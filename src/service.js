const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { StatusCodeError } = require('./endpointHelper.js');
const { authRouter, setAuthUser } = require('./routes/authRouter.js');
const orderRouter = require('./routes/orderRouter.js');
const franchiseRouter = require('./routes/franchiseRouter.js');
const userRouter = require('./routes/userRouter.js');
const version = require('./version.json');
const metrics = require('./metrics.js');
const logger = require('./logger.js');

const app = express();
// The service runs behind one load balancer hop, so trust exactly one X-Forwarded-For entry.
// That gives req.ip the real client address without letting clients spoof it with extra entries.
app.set('trust proxy', 1);
app.use(express.json());
app.use(helmet());
app.use(logger.httpLogger);
app.use(metrics.requestTracker);
app.use(setAuthUser);

// CORS: only reflect origins on an explicit allowlist. Never pair a reflected
// arbitrary origin with Allow-Credentials. Configure extra origins via the
// ALLOWED_ORIGINS env var (comma-separated).
const allowedOrigins = new Set(
  [
    'https://pizza.pizza-dabigmoosebyu.click',
    'http://localhost:5173',
    'http://localhost:3000',
    ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : []),
  ].map((o) => o.trim()).filter(Boolean)
);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
  next();
});

// Rate limit authentication to slow credential brute force (V8).
// Disabled under test so the suite's many auth calls from one IP aren't throttled.
const authLimiter =
  process.env.NODE_ENV === 'test'
    ? (req, res, next) => next()
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 30,
        standardHeaders: true,
        legacyHeaders: false,
        message: { message: 'too many authentication attempts, please try again later' },
      });

const apiRouter = express.Router();
app.use('/api', apiRouter);
apiRouter.use('/auth', authLimiter, metrics.authTracker, authRouter);
apiRouter.use('/user', userRouter);
apiRouter.use('/order', metrics.pizzaTracker, orderRouter);
apiRouter.use('/franchise', franchiseRouter);

apiRouter.use('/docs', (req, res) => {
  res.json({
    version: version.version,
    endpoints: [...authRouter.docs, ...userRouter.docs, ...orderRouter.docs, ...franchiseRouter.docs],
  });
});

app.get('/', (req, res) => {
  res.json({
    message: 'welcome to JWT Pizza',
    version: version.version,
  });
});

app.use('*', (req, res) => {
  res.status(404).json({
    message: 'unknown endpoint',
  });
});

app.use(logger.errorLogger);

// Default error handler for all exceptions and errors.
// Never leak stack traces or internal error details to clients. The full error is
// already logged server-side by logger.errorLogger above. Only intentional
// StatusCodeError messages are surfaced; any other error returns a generic message.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const statusCode = err.statusCode ?? 500;
  // Only surface messages from intentional StatusCodeErrors (developer-authored).
  // Unexpected errors (SQL errors, JSON parse errors, etc.) get a generic message so
  // internal details are never leaked. Stack traces are never sent to the client.
  const message = err instanceof StatusCodeError ? err.message : 'internal server error';
  res.status(statusCode).json({ message, requestId: req.headers['x-request-id'] });
});

module.exports = app;
