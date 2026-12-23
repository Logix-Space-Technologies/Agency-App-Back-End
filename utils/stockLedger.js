// Reads the Stock Ledger (filled by database triggers, scripts/stock_ledger). Balances are sums of its lines, so a day's
// opening is exactly the previous day's closing. "Free" (in the store) = total - with salespeople, as on the Stock page.

// Date the ledger started, or null when it is not installed.
const ledgerStart = async (db) => {
  try {
    const [[r]] = await db.query("SELECT DATE_FORMAT(MIN(at), '%Y-%m-%d') AS date FROM stock_ledger");
    return r && r.date ? r.date : null;
  } catch (e) {
    if (e.code === "ER_NO_SUCH_TABLE") return null;
    throw e;
  }
};

// Free stock at the end of each day, per product. Map(product_id -> { before, days: Map(date -> change) }).
const freeByDay = async (db, fromDate, toDate) => {
  const [rows] = await db.query(
    `SELECT product_id, IF(at < ? OR source = 'opening', '', DATE_FORMAT(at, '%Y-%m-%d')) AS day, SUM(total_change - staff_change) AS q
     FROM stock_ledger WHERE at < DATE_ADD(?, INTERVAL 1 DAY) GROUP BY product_id, day`,
    [fromDate, toDate]
  );
  const map = new Map();
  for (const r of rows) {
    const key = String(r.product_id);
    if (!map.has(key)) map.set(key, { before: 0, days: new Map() });
    if (r.day === "") map.get(key).before = Number(r.q);
    else map.get(key).days.set(r.day, Number(r.q));
  }
  return map;
};

module.exports = { ledgerStart, freeByDay };
