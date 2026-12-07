const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const config = require('../config.js');
const { StatusCodeError } = require('../endpointHelper.js');
const { Role } = require('../model/model.js');
const dbModel = require('./dbModel.js');
const logger = require('../logger.js');
class DB {
  constructor() {
    this.initialized = this.initializeDatabase();
  }

  async getMenu() {
    const connection = await this.getConnection();
    try {
      const rows = await this.query(connection, `SELECT * FROM menu`);
      return rows;
    } finally {
      connection.end();
    }
  }

  async addMenuItem(item) {
    const connection = await this.getConnection();
    try {
      const addResult = await this.query(connection, `INSERT INTO menu (title, description, image, price) VALUES (?, ?, ?, ?)`, [item.title, item.description, item.image, item.price]);
      return { ...item, id: addResult.insertId };
    } finally {
      connection.end();
    }
  }

  async addUser(user) {
    const connection = await this.getConnection();
    try {
      const hashedPassword = await bcrypt.hash(user.password, 10);

      const userResult = await this.query(connection, `INSERT INTO user (name, email, password) VALUES (?, ?, ?)`, [user.name, user.email, hashedPassword]);
      const userId = userResult.insertId;
      for (const role of user.roles) {
        switch (role.role) {
          case Role.Franchisee: {
            const franchiseId = await this.getID(connection, 'name', role.object, 'franchise');
            await this.query(connection, `INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`, [userId, role.role, franchiseId]);
            break;
          }
          default: {
            await this.query(connection, `INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`, [userId, role.role, 0]);
            break;
          }
        }
      }
      return { ...user, id: userId, password: undefined };
    } finally {
      connection.end();
    }
  }

  async getUser(email, password) {
    const connection = await this.getConnection();
    try {
      const userResult = await this.query(connection, `SELECT * FROM user WHERE email=?`, [email]);
      const user = userResult[0];
      if (!user || !password || !(await bcrypt.compare(password, user.password))) {
        throw new StatusCodeError('unknown user', 404);
      }

      const roleResult = await this.query(connection, `SELECT * FROM userRole WHERE userId=?`, [user.id]);
      const roles = roleResult.map((r) => {
        return { objectId: r.objectId || undefined, role: r.role };
      });

      return { ...user, roles: roles, password: undefined };
    } finally {
      connection.end();
    }
  }

  // Fetch a user by id (no password check). Reuses an existing connection.
  async getUserById(connection, userId) {
    const userResult = await this.query(connection, `SELECT * FROM user WHERE id=?`, [userId]);
    const user = userResult[0];
    if (!user) {
      throw new StatusCodeError('unknown user', 404);
    }
    const roleResult = await this.query(connection, `SELECT * FROM userRole WHERE userId=?`, [user.id]);
    const roles = roleResult.map((r) => {
      return { objectId: r.objectId || undefined, role: r.role };
    });
    return { ...user, roles: roles, password: undefined };
  }

  async updateUser(userId, name, email, password) {
    const connection = await this.getConnection();
    try {
      const setClauses = [];
      const values = [];
      if (password) {
        const hashedPassword = await bcrypt.hash(password, 10);
        setClauses.push('password=?');
        values.push(hashedPassword);
      }
      if (email) {
        setClauses.push('email=?');
        values.push(email);
      }
      if (name) {
        setClauses.push('name=?');
        values.push(name);
      }
      if (setClauses.length > 0) {
        const query = `UPDATE user SET ${setClauses.join(', ')} WHERE id=?`;
        await this.query(connection, query, [...values, userId]);
      }
      // Must await before the finally closes the shared connection.
      return await this.getUserById(connection, userId);
    } finally {
      connection.end();
    }
  }

  async getUsers(page = 1, limit = 10, nameFilter = '*') {
    const connection = await this.getConnection();

    page = Number(page);
    limit = Number(limit);
    const offset = (page - 1) * limit;
    nameFilter = nameFilter.replace(/\*/g, '%');

    try {
      let users = await this.query(connection, `SELECT id, name, email FROM user WHERE name LIKE ? ORDER BY id LIMIT ${limit + 1} OFFSET ${offset}`, [nameFilter]);

      const more = users.length > limit;
      if (more) {
        users = users.slice(0, limit);
      }

      for (const user of users) {
        const roleResult = await this.query(connection, `SELECT * FROM userRole WHERE userId=?`, [user.id]);
        user.roles = roleResult.map((r) => {
          return { objectId: r.objectId || undefined, role: r.role };
        });
      }
      return [users, more];
    } finally {
      connection.end();
    }
  }

  // A deleted user's orders are intentionally kept so franchise revenue history stays intact.
  async deleteUser(userId) {
    const connection = await this.getConnection();
    try {
      await connection.beginTransaction();
      try {
        await this.query(connection, `DELETE FROM auth WHERE userId=?`, [userId]);
        await this.query(connection, `DELETE FROM userRole WHERE userId=?`, [userId]);
        const deleteResult = await this.query(connection, `DELETE FROM user WHERE id=?`, [userId]);
        if (deleteResult.affectedRows === 0) {
          throw new StatusCodeError('unknown user', 404);
        }
        await connection.commit();
      } catch (err) {
        await connection.rollback();
        throw err;
      }
    } finally {
      connection.end();
    }
  }

  async loginUser(userId, token) {
    token = this.getTokenSignature(token);
    const connection = await this.getConnection();
    try {
      await this.query(connection, `INSERT INTO auth (token, userId) VALUES (?, ?) ON DUPLICATE KEY UPDATE token=token`, [token, userId]);
    } finally {
      connection.end();
    }
  }

  async isLoggedIn(token) {
    token = this.getTokenSignature(token);
    const connection = await this.getConnection();
    try {
      const authResult = await this.query(connection, `SELECT userId FROM auth WHERE token=?`, [token]);
      return authResult.length > 0;
    } finally {
      connection.end();
    }
  }

  async logoutUser(token) {
    token = this.getTokenSignature(token);
    const connection = await this.getConnection();
    try {
      await this.query(connection, `DELETE FROM auth WHERE token=?`, [token]);
    } finally {
      connection.end();
    }
  }

  async getOrders(user, page = 1) {
    const connection = await this.getConnection();
    try {
      const offset = this.getOffset(page, config.db.listPerPage);
      const orders = await this.query(connection, `SELECT id, franchiseId, storeId, date FROM dinerOrder WHERE dinerId=? LIMIT ${offset},${config.db.listPerPage}`, [user.id]);
      for (const order of orders) {
        let items = await this.query(connection, `SELECT id, menuId, description, price FROM orderItem WHERE orderId=?`, [order.id]);
        order.items = items;
      }
      return { dinerId: user.id, orders: orders, page };
    } finally {
      connection.end();
    }
  }

  async addDinerOrder(user, order) {
    const connection = await this.getConnection();
    try {
      const orderResult = await this.query(connection, `INSERT INTO dinerOrder (dinerId, franchiseId, storeId, date) VALUES (?, ?, ?, now())`, [user.id, order.franchiseId, order.storeId]);
      const orderId = orderResult.insertId;
      const storedItems = [];
      for (const item of order.items) {
        // Never trust client-supplied price/description. Look up the authoritative
        // menu row by id and store its values; reject unknown menu items.
        const menuRows = await this.query(connection, `SELECT id, description, price FROM menu WHERE id=?`, [item.menuId]);
        const menuItem = menuRows[0];
        if (!menuItem) {
          throw new StatusCodeError(`unknown menu item ${item.menuId}`, 400);
        }
        await this.query(connection, `INSERT INTO orderItem (orderId, menuId, description, price) VALUES (?, ?, ?, ?)`, [orderId, menuItem.id, menuItem.description, menuItem.price]);
        storedItems.push({ menuId: menuItem.id, description: menuItem.description, price: menuItem.price });
      }
      return { ...order, items: storedItems, id: orderId };
    } finally {
      connection.end();
    }
  }

  async createFranchise(franchise) {
    const connection = await this.getConnection();
    try {
      for (const admin of franchise.admins) {
        const adminUser = await this.query(connection, `SELECT id, name FROM user WHERE email=?`, [admin.email]);
        if (adminUser.length == 0) {
          throw new StatusCodeError(`unknown user for franchise admin ${admin.email} provided`, 404);
        }
        admin.id = adminUser[0].id;
        admin.name = adminUser[0].name;
      }

      const franchiseResult = await this.query(connection, `INSERT INTO franchise (name) VALUES (?)`, [franchise.name]);
      franchise.id = franchiseResult.insertId;

      for (const admin of franchise.admins) {
        await this.query(connection, `INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`, [admin.id, Role.Franchisee, franchise.id]);
      }

      return franchise;
    } finally {
      connection.end();
    }
  }

  async deleteFranchise(franchiseId) {
    const connection = await this.getConnection();
    try {
      await connection.beginTransaction();
      try {
        await this.query(connection, `DELETE FROM store WHERE franchiseId=?`, [franchiseId]);
        await this.query(connection, `DELETE FROM userRole WHERE objectId=?`, [franchiseId]);
        await this.query(connection, `DELETE FROM franchise WHERE id=?`, [franchiseId]);
        await connection.commit();
      } catch {
        await connection.rollback();
        throw new StatusCodeError('unable to delete franchise', 500);
      }
    } finally {
      connection.end();
    }
  }

  async getFranchises(authUser, page = 0, limit = 10, nameFilter = '*') {
    const connection = await this.getConnection();

    // Coerce and bound pagination inputs so they can never break out of the numeric
    // SQL context (these reach a public, unauthenticated endpoint).
    page = Math.max(0, Number(page) || 0);
    limit = Math.min(100, Math.max(1, Number(limit) || 10));
    const offset = page * limit;
    nameFilter = nameFilter.replace(/\*/g, '%');

    try {
      let franchises = await this.query(connection, `SELECT id, name FROM franchise WHERE name LIKE ? LIMIT ${limit + 1} OFFSET ${offset}`, [nameFilter]);

      const more = franchises.length > limit;
      if (more) {
        franchises = franchises.slice(0, limit);
      }

      for (const franchise of franchises) {
        if (authUser?.isRole(Role.Admin)) {
          await this.getFranchise(franchise);
        } else {
          franchise.stores = await this.query(connection, `SELECT id, name FROM store WHERE franchiseId=?`, [franchise.id]);
        }
      }
      return [franchises, more];
    } finally {
      connection.end();
    }
  }

  async getUserFranchises(userId) {
    const connection = await this.getConnection();
    try {
      let franchiseIds = await this.query(connection, `SELECT objectId FROM userRole WHERE role='franchisee' AND userId=?`, [userId]);
      if (franchiseIds.length === 0) {
        return [];
      }

      franchiseIds = franchiseIds.map((v) => v.objectId);
      const placeholders = franchiseIds.map(() => '?').join(',');
      const franchises = await this.query(connection, `SELECT id, name FROM franchise WHERE id in (${placeholders})`, franchiseIds);
      for (const franchise of franchises) {
        await this.getFranchise(franchise);
      }
      return franchises;
    } finally {
      connection.end();
    }
  }

  async getFranchise(franchise) {
    const connection = await this.getConnection();
    try {
      franchise.admins = await this.query(connection, `SELECT u.id, u.name, u.email FROM userRole AS ur JOIN user AS u ON u.id=ur.userId WHERE ur.objectId=? AND ur.role='franchisee'`, [franchise.id]);

      franchise.stores = await this.query(connection, `SELECT s.id, s.name, COALESCE(SUM(oi.price), 0) AS totalRevenue FROM dinerOrder AS do JOIN orderItem AS oi ON do.id=oi.orderId RIGHT JOIN store AS s ON s.id=do.storeId WHERE s.franchiseId=? GROUP BY s.id`, [franchise.id]);

      return franchise;
    } finally {
      connection.end();
    }
  }

  async createStore(franchiseId, store) {
    const connection = await this.getConnection();
    try {
      const insertResult = await this.query(connection, `INSERT INTO store (franchiseId, name) VALUES (?, ?)`, [franchiseId, store.name]);
      return { id: insertResult.insertId, franchiseId, name: store.name };
    } finally {
      connection.end();
    }
  }

  async deleteStore(franchiseId, storeId) {
    const connection = await this.getConnection();
    try {
      await this.query(connection, `DELETE FROM store WHERE franchiseId=? AND id=?`, [franchiseId, storeId]);
    } finally {
      connection.end();
    }
  }

  getOffset(currentPage = 1, listPerPage) {
    return (currentPage - 1) * [listPerPage];
  }

  getTokenSignature(token) {
    const parts = token.split('.');
    if (parts.length > 2) {
      return parts[2];
    }
    return '';
  }

  async query(connection, sql, params) {
    const [results] = await logger.dbExecute(connection, sql, params);
    return results;
  }

  async getID(connection, key, value, table) {
    const rows = await this.query(connection, `SELECT id FROM ${table} WHERE ${key}=?`, [value]);
    if (rows.length > 0) {
      return rows[0].id;
    }
    throw new Error('No ID found');
  }

  async getConnection() {
    // Make sure the database is initialized before trying to get a connection.
    await this.initialized;
    return this._getConnection();
  }

  async _getConnection(setUse = true) {
    const { host, database } = config.db.connection;
    return logger.dbConnect(
      async () => {
        const connection = await mysql.createConnection({
          host,
          user: config.db.connection.user,
          password: config.db.connection.password,
          connectTimeout: config.db.connection.connectTimeout,
          decimalNumbers: true,
        });
        if (setUse) {
          try {
            await connection.query(`USE ${database}`);
          } catch (err) {
            connection.end();
            throw err;
          }
        }
        return connection;
      },
      { host, database }
    );
  }

  async initializeDatabase() {
    try {
      const connection = await this._getConnection(false);
      try {
        const dbExists = await this.checkDatabaseExists(connection);
        console.log(dbExists ? 'Database exists' : 'Database does not exist, creating it');

        await connection.query(`CREATE DATABASE IF NOT EXISTS ${config.db.connection.database}`);
        await connection.query(`USE ${config.db.connection.database}`);

        if (!dbExists) {
          console.log('Successfully created database');
        }

        for (const statement of dbModel.tableCreateStatements) {
          await connection.query(statement);
        }

        if (!dbExists) {
          // Never ship a known default admin password. Use the configured/env password,
          // otherwise generate a strong random one and surface it once so the operator can capture it.
          let adminPassword = process.env.ADMIN_INITIAL_PASSWORD || config.defaultAdminPassword;
          if (!adminPassword) {
            adminPassword = crypto.randomBytes(24).toString('base64url');
            console.log(`Generated initial admin password for a@jwt.com (store it now, it will not be shown again): ${adminPassword}`);
          }
          const defaultAdmin = { name: '常用名字', email: 'a@jwt.com', password: adminPassword, roles: [{ role: Role.Admin }] };
          // Not awaited: addUser() calls getConnection() which awaits this.initialized,
          // the very promise initializeDatabase is resolving. Awaiting here would deadlock.
          this.addUser(defaultAdmin);
        }
      } finally {
        connection.end();
      }
    } catch (err) {
      // Never log config.db.connection itself: it contains the database password.
      const { host, database } = config.db.connection;
      console.error(JSON.stringify({ message: 'Error initializing database', exception: err.message, host, database }));
      logger.log('error', 'db', { event: 'initialize', host, database, error: err.message });
    }
  }

  async checkDatabaseExists(connection) {
    const rows = await this.query(connection, `SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?`, [config.db.connection.database]);
    return rows.length > 0;
  }
}

const db = new DB();
module.exports = { Role, DB: db };
