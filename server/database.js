import { access, mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';

function dataDirectory() {
  if (process.env.PARFUM_DATA_DIR) return path.resolve(process.env.PARFUM_DATA_DIR);
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ParfumProjets', 'data');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'ParfumProjets', 'data');
  return path.join(os.homedir(), '.local', 'share', 'ParfumProjets', 'data');
}

const databaseFile = path.join(dataDirectory(), 'parfum.sqlite');

export async function databaseExists() {
  try {
    await access(databaseFile);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function quotePragmaString(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function sqliteSql(sql) {
  return sql
    .replace(/\bnow\(\)/gi, 'CURRENT_TIMESTAMP')
    .replace(/::(?:int|json)\b/gi, '')
    .replace(/\s+FOR UPDATE\b/gi, '')
    .replace(/CURRENT_DATE\s*\+\s*7\b/gi, "date('now', '+7 day')");
}

function makeQuery(database) {
  return async (sql, values = []) => {
    const parameterIndexes = [];
    const positionalSql = sql.replace(/\$(\d+)/g, (_, index) => {
      parameterIndexes.push(Number(index) - 1);
      return '?';
    });
    const statement = database.prepare(sqliteSql(positionalSql));
    const normalizedValues = values.map(value => typeof value === 'boolean' ? Number(value) : value);
    // PostgreSQL placeholders can be repeated or appear out of order. SQLite's
    // bare `?` placeholders are positional, so duplicate values by SQL order.
    const parameters = parameterIndexes.length
      ? parameterIndexes.map(index => normalizedValues[index])
      : normalizedValues;
    if (statement.reader) {
      const rows = statement.all(...parameters).map(row => {
        for (const key of ['participants', 'references', 'dashboard_note', 'top_notes', 'heart_notes', 'base_notes', 'accords']) {
          if (typeof row[key] === 'string') {
            try { row[key] = JSON.parse(row[key]); } catch { }
          }
        }
        return row;
      });
      return { rows, rowCount: rows.length };
    }
    const result = statement.run(...parameters);
    return { rows: [], rowCount: result.changes, lastInsertRowid: result.lastInsertRowid };
  };
}

function makePool(database, password) {
  const query = makeQuery(database);
  return {
    query,
    async connect() {
      const clientDatabase = new Database(databaseFile, { timeout: 5000 });
      clientDatabase.pragma("cipher = 'chacha20'");
      clientDatabase.pragma(`key = ${quotePragmaString(password)}`);
      clientDatabase.pragma('foreign_keys = ON');
      clientDatabase.pragma('secure_delete = ON');
      clientDatabase.pragma('encrypt_temp_db = 1');
      return { query: makeQuery(clientDatabase), release() { clientDatabase.close(); } };
    },
    async end() { database.close(); }
  };
}

export async function openLocalDatabase(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256 || password.includes('\0')) {
    throw new Error('Choisissez un mot de passe de 12 à 256 caractères.');
  }

  const directory = dataDirectory();
  await mkdir(directory, { recursive: true });
  const existed = await databaseExists();
  const database = new Database(databaseFile, { timeout: 5000 });

  try {
    database.pragma("cipher = 'chacha20'");
    database.pragma(`key = ${quotePragmaString(password)}`);
    database.pragma('temp_store = MEMORY');
    database.pragma('encrypt_temp_db = 1');
    database.pragma('journal_mode = WAL');
    database.pragma('foreign_keys = ON');
    database.pragma('secure_delete = ON');

    if (existed) database.prepare('SELECT count(*) FROM sqlite_master').get();
    const schemaPath = fileURLToPath(new URL('../db/schema.sql', import.meta.url));
    database.exec(await readFile(schemaPath, 'utf8'));
    return makePool(database, password);
  } catch (error) {
    database.close();
    if (!existed) {
      const { rm } = await import('node:fs/promises');
      await rm(databaseFile, { force: true }).catch(() => {});
      await rm(`${databaseFile}-wal`, { force: true }).catch(() => {});
      await rm(`${databaseFile}-shm`, { force: true }).catch(() => {});
    }
    if (existed) throw new Error('Mot de passe incorrect ou base locale illisible.');
    throw error;
  }
}
