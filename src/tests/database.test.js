// Direct tests of DB-layer error and edge paths that the route tests don't reach.
jest.mock('mysql2/promise', () => require('./testUtils.js').createMockMysql());
jest.mock('bcrypt', () => require('./testUtils.js').mockBcrypt);

const mysql = require('mysql2/promise');
const { DB } = require('../database/database.js');
const logger = require('../logger.js');

let connection;

beforeAll(async () => {
  await DB.initialized;
  // The mock hands out one shared connection object, so spies on it affect the DB class.
  connection = await mysql.createConnection();
});

afterEach(() => {
  jest.restoreAllMocks();
});

test('getUserById rejects an unknown user with 404', async () => {
  await expect(DB.getUserById(connection, 9999)).rejects.toMatchObject({ message: 'unknown user', statusCode: 404 });
});

test('getID throws when no row matches', async () => {
  await expect(DB.getID(connection, 'email', 'nobody@test.com', 'user')).rejects.toThrow('No ID found');
});

test('getTokenSignature returns an empty string for a malformed token', () => {
  expect(DB.getTokenSignature('not-a-jwt')).toBe('');
  expect(DB.getTokenSignature('a.b.sig')).toBe('sig');
});

test('getFranchises reports more pages when results exceed the limit', async () => {
  for (const name of ['pageA', 'pageB', 'pageC']) {
    await DB.createFranchise({ name, admins: [] });
  }

  const [firstPage, more] = await DB.getFranchises(null, 0, 2, 'page*');
  expect(firstPage.map((f) => f.name)).toEqual(['pageA', 'pageB']);
  expect(more).toBe(true);

  const [lastPage, moreAfterLast] = await DB.getFranchises(null, 1, 2, 'page*');
  expect(lastPage.map((f) => f.name)).toEqual(['pageC']);
  expect(moreAfterLast).toBe(false);
});

test('deleteFranchise rolls back and returns 500 when a delete fails', async () => {
  const franchise = await DB.createFranchise({ name: 'rollbackMe', admins: [] });
  const rollback = jest.spyOn(connection, 'rollback');
  const commit = jest.spyOn(connection, 'commit');
  jest.spyOn(connection, 'execute').mockRejectedValueOnce(new Error('boom'));

  await expect(DB.deleteFranchise(franchise.id)).rejects.toMatchObject({ message: 'unable to delete franchise', statusCode: 500 });
  expect(rollback).toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

test('getConnection closes the connection and rethrows when USE fails', async () => {
  const end = jest.spyOn(connection, 'end');
  jest.spyOn(connection, 'query').mockRejectedValueOnce(new Error('unknown database'));

  await expect(DB.getConnection()).rejects.toThrow('unknown database');
  expect(end).toHaveBeenCalled();
});

test('initializeDatabase logs connection failures without leaking the password', async () => {
  jest.spyOn(mysql, 'createConnection').mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

  await expect(DB.initializeDatabase()).resolves.toBeUndefined();

  expect(consoleError).toHaveBeenCalledTimes(1);
  const logged = JSON.parse(consoleError.mock.calls[0][0]);
  expect(logged).toMatchObject({ message: 'Error initializing database', exception: 'connect ECONNREFUSED' });
  expect(logged).not.toHaveProperty('password');
  expect(consoleError.mock.calls[0][0]).not.toMatch(/password/i);
});

test('logger.parseBody decodes Buffer bodies', () => {
  expect(logger.parseBody(Buffer.from('{"a":1}'))).toEqual({ a: 1 });
  expect(logger.parseBody(Buffer.from('plain text'))).toBe('plain text');
});
