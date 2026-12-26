import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { normalizeProfile } from './contracts.mjs';

const deriveKey = promisify(scrypt);
const digest = value => createHash('sha256').update(value).digest('hex');
const decode = row => row && JSON.parse(row.data);

export function openStore(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, profile TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS google_identities (
      subject TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS carts (user_id TEXT PRIMARY KEY REFERENCES users(id), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS confirmations (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), revision TEXT NOT NULL,
      expires INTEGER NOT NULL, high_value_ack INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS confirmations_user ON confirmations(user_id);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, created DESC);
    CREATE TABLE IF NOT EXISTS genie_conversations (
      session_hash TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE,
      data TEXT NOT NULL
    );
  `);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const save = (table, userId, value) => run(
    `INSERT INTO ${table} (user_id,data) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data`,
    userId, JSON.stringify(value));
  return {
    close: () => db.close(),
    googleUser(subject) {
      const row = get('SELECT users.id, users.profile FROM google_identities JOIN users ON users.id = google_identities.user_id WHERE google_identities.subject = ?', subject);
      return row && { id: row.id, profile: JSON.parse(row.profile) };
    },
    createGoogleUser(subject) {
      const existing = this.googleUser(subject);
      if (existing) return existing;
      return this.transaction(() => {
        const user = { id: randomUUID(), profile: normalizeProfile({ city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 }) };
        run('INSERT INTO users VALUES (?,?,?,?)', user.id, null, null, JSON.stringify(user.profile));
        run('INSERT INTO google_identities VALUES (?,?)', subject, user.id);
        return user;
      });
    },
    transaction(work) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async createUser(input, email = null, password = null) {
      const profile = normalizeProfile(input);
      const user = { id: randomUUID(), profile };
      let stored = null;
      if (password) {
        const salt = randomBytes(16).toString('hex');
        const key = await deriveKey(password, salt, 64);
        stored = `${salt}:${key.toString('hex')}`;
      }
      const result = run('INSERT INTO users VALUES (?,?,?,?) ON CONFLICT(email) DO NOTHING',
        user.id, email, stored, JSON.stringify(profile));
      return result.changes ? user : null;
    },
    async authenticate(email, password) {
      const row = get('SELECT * FROM users WHERE email = ?', email);
      const [salt, hash] = row?.password?.split(':') ?? ['00000000000000000000000000000000', '00'.repeat(64)];
      const key = await deriveKey(password, salt, 64);
      return timingSafeEqual(key, Buffer.from(hash, 'hex')) && row
        ? { id: row.id, profile: JSON.parse(row.profile) } : null;
    },
    createSession(userId, ttl = 86_400_000) {
      const token = randomBytes(32).toString('base64url');
      run('DELETE FROM sessions WHERE expires <= ?', Date.now());
      run('INSERT INTO sessions VALUES (?,?,?)', digest(token), userId, Date.now() + ttl);
      return token;
    },
    session(token) {
      const row = get(`SELECT users.id, users.profile FROM sessions JOIN users ON users.id=sessions.user_id
        WHERE sessions.hash = ? AND sessions.expires > ?`, digest(token), Date.now());
      return row && { id: row.id, profile: JSON.parse(row.profile) };
    },
    revoke: token => run('DELETE FROM sessions WHERE hash = ?', digest(token)),
    updateProfile(userId, profile) {
      run('UPDATE users SET profile = ? WHERE id = ?', JSON.stringify(profile), userId);
      this.invalidate(userId);
    },
    cart: userId => decode(get('SELECT data FROM carts WHERE user_id = ?', userId)),
    saveCart: (userId, cart) => save('carts', userId, cart),
    conversation: token => decode(get('SELECT data FROM genie_conversations WHERE session_hash = ?', digest(token))),
    saveConversation: (token, state) => run(`
      INSERT INTO genie_conversations (session_hash, data)
      SELECT hash, ? FROM sessions WHERE hash = ?
      ON CONFLICT(session_hash) DO UPDATE SET data=excluded.data
    `, JSON.stringify(state), digest(token)),
    confirmation: (userId, id) => get('SELECT * FROM confirmations WHERE user_id = ? AND id = ?', userId, id),
    saveConfirmation: (userId, id, revision, expires, acknowledged) =>
      run('INSERT INTO confirmations VALUES (?,?,?,?,?)', id, userId, revision, expires, Number(acknowledged)),
    invalidate: userId => run('DELETE FROM confirmations WHERE user_id = ?', userId),
    saveOrder: (userId, order) => run('INSERT INTO orders VALUES (?,?,?,?)',
      order.order_id, userId, Date.parse(order.placed_at), JSON.stringify(order)),
    getOrder: (userId, id) => decode(id
      ? get('SELECT data FROM orders WHERE user_id = ? AND id = ?', userId, id)
      : get('SELECT data FROM orders WHERE user_id = ? ORDER BY created DESC, rowid DESC LIMIT 1', userId)),
    listOrders: userId => db.prepare('SELECT data FROM orders WHERE user_id = ? ORDER BY created DESC, rowid DESC LIMIT 20')
      .all(userId).map(decode),
    updateOrder: (userId, order) => run('UPDATE orders SET data = ? WHERE user_id = ? AND id = ?',
      JSON.stringify(order), userId, order.order_id),
  };
}
