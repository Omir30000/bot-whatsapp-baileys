import mysql from 'mysql2/promise';
import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';

let pool;

function getPool() {
  if (!pool) {
    pool = mysql.createPool({
      host: process.env.MYSQL_HOST,
      port: Number(process.env.MYSQL_PORT || 3306),
      user: process.env.MYSQL_USER,
      password: process.env.MYSQL_PASSWORD,
      database: process.env.MYSQL_DATABASE,
      waitForConnections: true,
      connectionLimit: 5,
    });
  }
  return pool;
}

export async function useMySQLAuthState(session = 'default') {
  const db = getPool();
  await db.query(`CREATE TABLE IF NOT EXISTS wa_auth (
    session VARCHAR(100) NOT NULL,
    key_id VARCHAR(255) NOT NULL,
    value LONGTEXT NOT NULL,
    PRIMARY KEY (session, key_id)
  )`);

  const writeData = async (data, key) => {
    const value = JSON.stringify(data, BufferJSON.replacer);
    await db.query(
      'INSERT INTO wa_auth (session, key_id, value) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
      [session, key, value]
    );
  };

  const readData = async (key) => {
    const [rows] = await db.query(
      'SELECT value FROM wa_auth WHERE session = ? AND key_id = ?',
      [session, key]
    );
    if (!rows.length) return null;
    return JSON.parse(rows[0].value, BufferJSON.reviver);
  };

  const removeData = async (key) => {
    await db.query('DELETE FROM wa_auth WHERE session = ? AND key_id = ?', [session, key]);
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(ids.map(async (id) => {
            let value = await readData(`${type}-${id}`);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }));
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              tasks.push(value ? writeData(value, key) : removeData(key));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: async () => writeData(creds, 'creds'),
  };
}
