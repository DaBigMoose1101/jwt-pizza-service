// Copy this file to `config.js` and fill in real values. `config.js` is gitignored
// and must NEVER be committed. If any of these values has ever been committed
// (check `git log -- src/config.js`), treat it as compromised and ROTATE it at the
// source, not just here — deleting the file does not remove it from git history.
module.exports = {
  // Any sufficiently long random string. Rotate if it has ever been committed.
  jwtSecret: process.env.JWT_SECRET || 'CHANGE_ME_random_secret',

  // Optional: initial admin password used only when the database is first created.
  // Leave unset to have a strong random password generated and printed once at startup.
  defaultAdminPassword: process.env.ADMIN_INITIAL_PASSWORD,

  db: {
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || 'CHANGE_ME_db_password',
      database: process.env.DB_NAME || 'pizza',
      connectTimeout: 60000,
    },
    listPerPage: 10,
  },
  factory: {
    url: process.env.FACTORY_URL || 'https://pizza-factory.cs329.click',
    apiKey: process.env.FACTORY_API_KEY || 'CHANGE_ME_factory_api_key',
  },
  metrics: {
    source: 'jwt-pizza-service-dev',
    endpointUrl: 'https://otlp-gateway-prod-us-west-0.grafana.net/otlp/v1/metrics',
    accountId: process.env.METRICS_ACCOUNT_ID || 'CHANGE_ME',
    apiKey: process.env.METRICS_API_KEY || 'CHANGE_ME_grafana_metrics_key',
  },
  logging: {
    source: 'jwt-pizza-service-dev',
    endpointUrl: 'https://logs-prod-021.grafana.net/loki/api/v1/push',
    accountId: process.env.LOGGING_ACCOUNT_ID || 'CHANGE_ME',
    apiKey: process.env.LOGGING_API_KEY || 'CHANGE_ME_grafana_logging_key',
  },
};
