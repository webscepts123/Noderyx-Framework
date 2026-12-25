import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

function assertConfig(config, fields) {
  for (const field of fields) {
    if (!config[field]) throw new Error(`Missing database configuration: ${field}`);
  }
}

// `type` picks the driver here; it is not a driver option. mysql2 warns about
// unknown keys today and has said it will throw on them, so it never travels.
function driverOptions({ type, ...options }) {
  return options;
}

export async function mysql(config) {
  assertConfig(config, ["host", "user", "database"]);
  const { createPool } = await import("mysql2/promise");
  const pool = createPool(driverOptions(config));
  return {
    kind: "mysql",
    query: async (sql, values = []) => {
      const [rows] = await pool.execute(sql, values);
      return rows;
    },
    transaction: async (work) => {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const result = await work(connection);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    },
    close: () => pool.end()
  };
}

export async function postgres(config) {
  assertConfig(config, ["connectionString"]);
  const { Pool } = await import("pg");
  const pool = new Pool(driverOptions(config));
  return {
    kind: "postgres",
    query: async (sql, values = []) => (await pool.query(sql, values)).rows,
    transaction: async (work) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end()
  };
}

export async function mongo(config) {
  assertConfig(config, ["url", "database"]);
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(config.url, config.options);
  await client.connect();
  const database = client.db(config.database);
  return {
    kind: "mongo",
    collection: (name) => database.collection(name),
    close: () => client.close()
  };
}

/**
 * SQLite through Node's built-in driver: no server and no package to install.
 * `file` is a path, or ":memory:" for a database that lives with the process.
 */
export async function sqlite(config) {
  assertConfig(config, ["file"]);
  const { DatabaseSync } = await import("node:sqlite");
  if (config.file !== ":memory:") await mkdir(dirname(resolve(config.file)), { recursive: true });
  const database = new DatabaseSync(config.file);
  database.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  if (config.file !== ":memory:") database.exec("PRAGMA journal_mode = WAL;");

  const bindable = (value) => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return Number(value);
    return value instanceof Date ? value.toISOString() : value;
  };
  const run = async (sql, values = []) => {
    const statement = database.prepare(sql);
    const parameters = values.map(bindable);
    if (statement.columns().length) return statement.all(...parameters);
    const { lastInsertRowid, changes } = statement.run(...parameters);
    return { insertId: Number(lastInsertRowid), affectedRows: Number(changes) };
  };

  // There is one connection, so anything that ran between BEGIN and COMMIT
  // would silently join that transaction. Work queues up instead. Inside a
  // transaction use the connection it hands over: db.query would wait forever.
  let tail = Promise.resolve();
  const exclusive = (work) => {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };

  return {
    kind: "sqlite",
    query: (sql, values) => exclusive(() => run(sql, values)),
    transaction: (work) => exclusive(async () => {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = await work({ query: run });
        database.exec("COMMIT");
        return result;
      } catch (error) {
        if (database.isTransaction) database.exec("ROLLBACK");
        throw error;
      }
    }),
    close: () => exclusive(() => database.close())
  };
}

export async function connect(config) {
  if (config.type === "sqlite") return sqlite(config);
  if (config.type === "mysql") return mysql(config);
  if (config.type === "postgres" || config.type === "postgresql") return postgres(config);
  if (config.type === "mongo" || config.type === "mongodb") return mongo(config);
  throw new Error(`Unsupported database type: ${config.type}`);
}
