// Tells the database who is changing stock and from where, so the Stock Ledger (scripts/stock_ledger) can name each line.
// The request is remembered for its whole async chain; every connection that may write is tagged with it.
const { AsyncLocalStorage } = require("async_hooks");
const { randomUUID } = require("crypto");

const store = new AsyncLocalStorage();
const USER_KEYS = ["userId", "loggedInUserId", "admin_id", "user_id", "added_by", "addedBy"];
const REF_KEYS = ["invoiceNumber", "sale_tracking_id", "app_invoice_id", "settlement_id", "purchase_id", "correction_id", "handover_id", "dailyStockId", "date", "saleDate", "reason", "staff_id", "marketing_staff_id"];

const requestContext = (req, res, next) => store.run({ req, id: randomUUID() }, next);

// [request id, action, user, reference] for the request in progress (all null outside a request).
const current = () => {
  const ctx = store.getStore();
  if (!ctx) return [null, null, null, null];
  const { req, id } = ctx;
  const path = req.route ? `${req.baseUrl || ""}${req.route.path}` : String(req.originalUrl || "").split("?")[0];
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const user = (req.staff && req.staff.user_id) || USER_KEYS.map((k) => Number(body[k])).find((n) => n > 0) || null;
  const customer = body.customer && body.customer.name ? [`customer=${body.customer.name}`] : [];
  const ref = customer.concat(REF_KEYS.filter((k) => ["string", "number"].includes(typeof body[k]) && body[k] !== "")
    .map((k) => `${k}=${body[k]}`))
    .join("; ");
  return [id, `${req.method} ${path}`.slice(0, 120), user === null ? null : String(user), ref.slice(0, 255) || null];
};

const WRITE = /^\s*(insert|update|delete|replace)\b/i;

const tagConnections = (db) => {
  const getConnection = db.getConnection.bind(db);
  db.getConnection = async () => {
    const connection = await getConnection();
    try {
      await connection.query("SET @app_request = ?, @app_action = ?, @app_user = ?, @app_ref = ?", current());
    } catch (error) {
      connection.release();
      throw error;
    }
    return connection;
  };
  // A write sent straight to the pool runs on a tagged connection too.
  for (const method of ["query", "execute"]) {
    const run = db[method].bind(db);
    db[method] = async (sql, params) => {
      if (!WRITE.test(typeof sql === "string" ? sql : sql && sql.sql)) return run(sql, params);
      const connection = await db.getConnection();
      try {
        return await connection[method](sql, params);
      } finally {
        connection.release();
      }
    };
  }
  return db;
};

module.exports = { requestContext, tagConnections };
