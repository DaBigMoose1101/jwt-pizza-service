// I made this change to rerun the github actions pipeline
const config = require('./config');
const version = require('./version.json');

const os = require('os');

const metricsConfig = config.metrics ?? {};
const ACTIVE_USER_WINDOW_MS = 5 * 60 * 1000;
// Most latency samples kept per reporting window for the p95. Past this, reservoir sampling keeps it representative.
const MAX_LATENCY_SAMPLES = 5000;

// Metrics stored in memory
const httpRequests = { total: 0, GET: 0, PUT: 0, POST: 0, DELETE: 0 };
const httpResponses = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
const authAttempts = { success: 0, failure: 0 };
const pizzas = { sold: 0, creationFailures: 0, revenue: 0 };
const activeUsers = new Map(); // userId -> last seen (ms)
const latency = { service: newLatencyWindow(), pizza: newLatencyWindow() };

function newLatencyWindow() {
  return { sum: 0, count: 0, max: 0, samples: [] };
}

function getCpuUsagePercentage() {
  const cpuUsage = os.loadavg()[0] / os.cpus().length;
  return Number((cpuUsage * 100).toFixed(2));
}

function getMemoryUsagePercentage() {
  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();
  const usedMemory = totalMemory - freeMemory;
  const memoryUsage = (usedMemory / totalMemory) * 100;
  return Number(memoryUsage.toFixed(2));
}

function elapsedMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function isSuccess(res) {
  return res.statusCode >= 200 && res.statusCode < 300;
}

function isServerError(res) {
  return res.statusCode >= 500;
}

function statusClass(res) {
  return `${Math.floor(res.statusCode / 100)}xx`;
}

function recordLatency(type, ms) {
  const stats = latency[type];
  stats.sum += ms;
  stats.count++;
  stats.max = Math.max(stats.max, ms);
  if (stats.samples.length < MAX_LATENCY_SAMPLES) {
    stats.samples.push(ms);
  } else {
    const slot = Math.floor(Math.random() * stats.count);
    if (slot < MAX_LATENCY_SAMPLES) {
      stats.samples[slot] = ms;
    }
  }
}

// Middleware to track every request: method counts, latency, and active users
function requestTracker(req, res, next) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    httpRequests.total++;
    if (req.method in httpRequests) {
      httpRequests[req.method]++;
    }
    const status = statusClass(res);
    if (status in httpResponses) {
      httpResponses[status]++;
    }
    recordLatency('service', elapsedMs(start));
    // req.user is populated by setAuthUser later in the chain, so read it here at finish time.
    if (req.user) {
      activeUsers.set(req.user.id, Date.now());
    }
  });
  next();
}

// Middleware for the auth router: login/register outcomes and logout
function authTracker(req, res, next) {
  // Login/register requests carry no token yet, so req.user is never set for them.
  // Capture the user from the response body instead so they count as active right away.
  let authenticatedUserId;
  const originalJson = res.json;
  if (typeof originalJson === 'function') {
    res.json = function (body) {
      authenticatedUserId = body?.user?.id;
      return originalJson.call(this, body);
    };
  }

  res.on('finish', () => {
    if (req.method === 'PUT' || req.method === 'POST') {
      const success = isSuccess(res);
      authAttempts[success ? 'success' : 'failure']++;
      if (success && authenticatedUserId !== undefined) {
        activeUsers.set(authenticatedUserId, Date.now());
      }
    } else if (req.method === 'DELETE' && isSuccess(res) && req.user) {
      // Runs after requestTracker's finish listener, so the user stays removed.
      activeUsers.delete(req.user.id);
    }
  });
  next();
}

// Middleware for the order router: pizza sales, revenue, failures, and creation latency.
// Only server-side failures (5xx: factory, database, chaos) count as creation failures; client
// errors such as an expired token or a bad request body show up in http_responses{status="4xx"}.
function pizzaTracker(req, res, next) {
  if (req.method !== 'POST' || req.path !== '/') {
    return next();
  }
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    recordLatency('pizza', elapsedMs(start));
    if (isSuccess(res)) {
      const items = req.body?.items ?? [];
      pizzas.sold += items.length;
      pizzas.revenue += items.reduce((total, item) => total + Number(item.price || 0), 0);
    } else if (isServerError(res)) {
      pizzas.creationFailures++;
    }
  });
  next();
}

function getActiveUserCount() {
  const cutoff = Date.now() - ACTIVE_USER_WINDOW_MS;
  for (const [userId, lastSeen] of activeUsers) {
    if (lastSeen < cutoff) {
      activeUsers.delete(userId);
    }
  }
  return activeUsers.size;
}

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// Average, p95 and max latency over the reporting window, then reset the window.
// Returns null when there was no traffic, so an idle service reports no data instead of a fast 0 ms.
function takeLatency(type) {
  const { sum, count, max, samples } = latency[type];
  latency[type] = newLatencyWindow();
  return count ? { avg: sum / count, p95: percentile(samples, 95), max } : null;
}

function buildMetrics() {
  const metrics = [];

  Object.keys(httpRequests).forEach((method) => {
    metrics.push(createMetric('http_requests', httpRequests[method], '1', 'sum', 'asInt', { method }));
  });

  Object.keys(httpResponses).forEach((status) => {
    metrics.push(createMetric('http_responses', httpResponses[status], '1', 'sum', 'asInt', { status }));
  });

  Object.keys(authAttempts).forEach((status) => {
    metrics.push(createMetric('auth_attempts', authAttempts[status], '1', 'sum', 'asInt', { status }));
  });

  // A non-monotonic sum: reported like http_requests, but allowed to go down as users go inactive or log out.
  metrics.push(createMetric('active_users', getActiveUserCount(), '{users}', 'sum', 'asInt', {}, { monotonic: false }));

  metrics.push(createMetric('cpu_usage', getCpuUsagePercentage(), '%', 'gauge', 'asDouble', {}));
  metrics.push(createMetric('memory_usage', getMemoryUsagePercentage(), '%', 'gauge', 'asDouble', {}));

  metrics.push(createMetric('pizzas_sold', pizzas.sold, '1', 'sum', 'asInt', {}));
  metrics.push(createMetric('pizza_creation_failures', pizzas.creationFailures, '1', 'sum', 'asInt', {}));
  metrics.push(createMetric('revenue', pizzas.revenue, 'BTC', 'sum', 'asDouble', {}));

  for (const type of Object.keys(latency)) {
    const stats = takeLatency(type);
    if (stats) {
      metrics.push(createMetric('latency', stats.avg, 'ms', 'gauge', 'asDouble', { type }));
      metrics.push(createMetric('latency_p95', stats.p95, 'ms', 'gauge', 'asDouble', { type }));
      metrics.push(createMetric('latency_max', stats.max, 'ms', 'gauge', 'asDouble', { type }));
    }
  }

  return metrics;
}

// Periodically send metrics to Grafana
function sendMetricsPeriodically(period) {
  const timer = setInterval(() => {
    try {
      sendMetricToGrafana(buildMetrics());
    } catch (error) {
      console.log('Error sending metrics', error);
    }
  }, period);
  timer.unref();
  return timer;
}

function createMetric(metricName, metricValue, metricUnit, metricType, valueType, attributes, { monotonic = true } = {}) {
  attributes = { ...attributes, source: metricsConfig.source, instance: os.hostname(), version: version.version };

  const metric = {
    name: metricName,
    unit: metricUnit,
    [metricType]: {
      dataPoints: [
        {
          [valueType]: metricValue,
          timeUnixNano: Date.now() * 1000000,
          attributes: [],
        },
      ],
    },
  };

  Object.keys(attributes).forEach((key) => {
    metric[metricType].dataPoints[0].attributes.push({
      key: key,
      value: { stringValue: attributes[key] },
    });
  });

  if (metricType === 'sum') {
    metric[metricType].aggregationTemporality = 'AGGREGATION_TEMPORALITY_CUMULATIVE';
    metric[metricType].isMonotonic = monotonic;
  }

  return metric;
}

function sendMetricToGrafana(metrics) {
  const body = {
    resourceMetrics: [
      {
        scopeMetrics: [
          {
            metrics,
          },
        ],
      },
    ],
  };

  fetch(`${metricsConfig.endpointUrl}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${metricsConfig.accountId}:${metricsConfig.apiKey}`, 'Content-Type': 'application/json' },
  })
    .then((response) => {
      if (!response.ok) {
        throw new Error(`HTTP status: ${response.status}`);
      }
    })
    .catch((error) => {
      console.error('Error pushing metrics:', error);
    });
}

module.exports = { requestTracker, authTracker, pizzaTracker, sendMetricsPeriodically };
