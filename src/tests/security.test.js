jest.mock('mysql2/promise', () => require('./testUtils.js').createMockMysql());
jest.mock('bcrypt', () => require('./testUtils.js').mockBcrypt);

const request = require('supertest');
const app = require('../service');
const { Role, DB } = require('../database/database.js');

const admin = { name: 'sec admin', email: 'secadmin@test.com', password: 'admin' };

beforeAll(async () => {
  await DB.addUser({ ...admin, roles: [{ role: Role.Admin }] });
});

// V0: a falsy/empty/missing password must never bypass the bcrypt check.
describe('empty-password auth bypass (V0)', () => {
  test('login with an empty password is rejected', async () => {
    const res = await request(app).put('/api/auth').send({ email: admin.email, password: '' });
    expect(res.status).toBe(400);
  });

  test('login with a missing password is rejected', async () => {
    const res = await request(app).put('/api/auth').send({ email: admin.email });
    expect(res.status).toBe(400);
  });

  test('login with a null password is rejected', async () => {
    const res = await request(app).put('/api/auth').send({ email: admin.email, password: null });
    expect(res.status).toBe(400);
  });

  test('login with the correct password still works', async () => {
    const res = await request(app).put('/api/auth').send({ email: admin.email, password: admin.password });
    expect(res.status).toBe(200);
  });
});

// V6: error responses must never include a stack trace or raw internal error details.
describe('error responses do not leak internals (V6)', () => {
  test('malformed JSON body does not return a stack trace', async () => {
    const res = await request(app).post('/api/auth').set('Content-Type', 'application/json').send('{bad json');
    expect(res.body).not.toHaveProperty('stack');
    expect(JSON.stringify(res.body)).not.toMatch(/at \w|\.js:\d+/); // no stack frames
  });

  test('404 responses contain no stack', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body).not.toHaveProperty('stack');
  });
});

// V7: CORS must not reflect an arbitrary origin together with credentials.
describe('CORS origin allowlist (V7)', () => {
  test('a disallowed origin is not reflected', async () => {
    const res = await request(app).get('/').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).not.toBe('https://evil.example');
    // When the origin is not allowed, credentials must not be granted to it.
    if (res.headers['access-control-allow-origin'] === 'https://evil.example') {
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    }
  });

  test('an allowlisted origin is reflected with credentials', async () => {
    const res = await request(app).get('/').set('Origin', 'http://localhost:5173');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });
});
