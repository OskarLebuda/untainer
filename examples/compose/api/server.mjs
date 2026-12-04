// A notes API on Postgres, with no dependencies: a minimal client of Postgres' wire protocol
// (version 3: trust authentication, simple queries, results as text).
//
//   GET /         { postgres: <version>, notes: [{ id, body, created_at }] }
//   POST /notes   the request body becomes a note; answers it
import { createServer } from 'node:http';
import { connect } from 'node:net';

const db = {
  host: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres',
  database: process.env.PGDATABASE ?? 'postgres',
};

/**
 * Run one SQL statement on a connection of its own.
 *
 * @param {string} sql - The statement.
 * @returns {Promise<Array<Record<string, string | null>>>} Its rows, by column name.
 */
function query(sql) {
  return new Promise((resolve, reject) => {
    const socket = connect(db.port, db.host);
    let buffer = Buffer.alloc(0);
    let columns = [];
    const rows = [];
    let error;
    let asked = false;
    socket.on('connect', () => {
      const params = Buffer.from(`user\0${db.user}\0database\0${db.database}\0\0`);
      const head = Buffer.alloc(8);
      head.writeInt32BE(8 + params.length, 0);
      head.writeInt32BE(3 << 16, 4); // protocol 3.0
      socket.write(Buffer.concat([head, params]));
    });
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      // each message: a type byte, a length (itself included), the body
      while (buffer.length >= 5 && buffer.length >= 1 + buffer.readInt32BE(1)) {
        const type = String.fromCharCode(buffer[0]);
        const body = buffer.subarray(5, 1 + buffer.readInt32BE(1));
        buffer = buffer.subarray(1 + buffer.readInt32BE(1));
        if (type === 'R' && body.readInt32BE(0) !== 0) {
          error = new Error('this client knows trust authentication only');
          socket.destroy();
        } else if (type === 'E') {
          error = new Error(fields(body).M ?? 'the query failed');
        } else if (type === 'T') {
          columns = names(body);
        } else if (type === 'D') {
          rows.push(Object.fromEntries(values(body).map((v, i) => [columns[i], v])));
        } else if (type === 'Z') {
          // ready for a query: after the start, send ours; after ours, done
          if (!asked && !error) {
            asked = true;
            const text = Buffer.from(`${sql}\0`);
            const head = Buffer.alloc(5);
            head.write('Q');
            head.writeInt32BE(4 + text.length, 1);
            socket.write(Buffer.concat([head, text]));
          } else {
            socket.end(Buffer.from([0x58, 0, 0, 0, 4])); // Terminate
            if (error) reject(error);
            else resolve(rows);
          }
        }
      }
    });
    socket.on('error', reject);
    socket.on('close', () => error && reject(error));
  });
}

/**
 * The fields of an ErrorResponse: a code byte, then text, for each.
 *
 * @param {Buffer} body - The message body.
 * @returns {Record<string, string>} The fields; `M` is the message.
 */
function fields(body) {
  const out = {};
  for (let at = 0; body[at];) {
    const end = body.indexOf(0, at + 1);
    out[String.fromCharCode(body[at])] = body.toString('utf8', at + 1, end);
    at = end + 1;
  }
  return out;
}

/**
 * The column names of a RowDescription.
 *
 * @param {Buffer} body - The message body.
 * @returns {string[]} The names.
 */
function names(body) {
  const out = [];
  for (let i = 0, at = 2; i < body.readInt16BE(0); i++) {
    const end = body.indexOf(0, at);
    out.push(body.toString('utf8', at, end));
    at = end + 1 + 18; // table, column, type, size, modifier, format
  }
  return out;
}

/**
 * The values of a DataRow, as text.
 *
 * @param {Buffer} body - The message body.
 * @returns {Array<string | null>} The values.
 */
function values(body) {
  const out = [];
  for (let i = 0, at = 2; i < body.readInt16BE(0); i++) {
    const length = body.readInt32BE(at);
    at += 4;
    out.push(length < 0 ? null : body.toString('utf8', at, at + length));
    at += Math.max(length, 0);
  }
  return out;
}

/**
 * Quote text as an SQL string literal.
 *
 * @param {string} text - The text.
 * @returns {string} The literal.
 */
function literal(text) {
  return `'${text.replaceAll("'", "''")}'`;
}

await query(
  'CREATE TABLE IF NOT EXISTS notes (id serial PRIMARY KEY, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())',
);
const [{ count }] = await query('SELECT count(*) FROM notes');
if (count === '0') await query(`INSERT INTO notes (body) VALUES ('hello from postgres')`);

createServer(async (req, res) => {
  try {
    if (req.method === 'POST' && req.url === '/notes') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const [note] = await query(
        `INSERT INTO notes (body) VALUES (${literal(body)}) RETURNING id, body, created_at`,
      );
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(note));
    } else if (req.method === 'GET' && req.url === '/') {
      const [{ version }] = await query('SELECT version()');
      const notes = await query('SELECT id, body, created_at FROM notes ORDER BY id');
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ postgres: version, notes }, null, 2));
    } else {
      res.writeHead(404).end();
    }
  } catch (error) {
    res.writeHead(500).end(`${error.message}\n`);
  }
}).listen(3000, () => console.log(`listening on :3000, notes in postgres at ${db.host}`));
