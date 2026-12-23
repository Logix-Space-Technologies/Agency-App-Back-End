// A hard reset sets the store's stock to a physical count (scripts/stock_reset) and records when. From that moment:
//  - nothing billed before it moves stock again (its pieces were already gone when the count was taken), and
//  - day-wise stock before that day is not shown.
// Without a reset (or before the table exists) everything behaves as before.
const getStockReset = async (db) => {
  try {
    const [[r]] = await db.query(
      `SELECT DATE_FORMAT(reset_at, '%Y-%m-%d %H:%i:%s') AS at, DATE_FORMAT(reset_at, '%Y-%m-%d') AS date,
              last_sale_id, last_purchase_id, last_return_id
       FROM stock_reset ORDER BY reset_at DESC LIMIT 1`
    );
    return r && r.at ? r : null;
  } catch (e) {
    if (e.code === "ER_NO_SUCH_TABLE") return null;
    throw e;
  }
};

// billDate 'YYYY-MM-DD', createdAt 'YYYY-MM-DD HH:mm:ss' in IST (only matters on the day of the reset itself).
const isBeforeReset = (reset, billDate, createdAt) => {
  const day = String(billDate || "").slice(0, 10);
  if (!reset || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  if (day < reset.date) return true;
  return day === reset.date && !!createdAt && String(createdAt) < reset.at;
};

// A sale already in the books. A phone bill keeps the time it was made on app_invoices; final_sale.created is when it was posted.
const saleIsBeforeReset = async (db, trackingId, saleDate) => {
  const reset = await getStockReset(db);
  if (!reset) return false;
  let date = saleDate;
  let created = null;
  if (trackingId) {
    const [[sale]] = await db.query(
      `SELECT DATE_FORMAT(DateofTransaction, '%Y-%m-%d') AS d, DATE_FORMAT(created, '%Y-%m-%d %H:%i:%s') AS c
       FROM final_sale WHERE sale_tracking_Id = ? ORDER BY isActive DESC, id DESC LIMIT 1`,
      [trackingId]
    );
    if (sale) { date = sale.d; created = sale.c; }
    if (String(date).slice(0, 10) === reset.date) {
      const [phone] = await db.query(
        "SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS c FROM app_invoices WHERE final_sale_tracking_id = ? LIMIT 1",
        [trackingId]
      );
      if (phone[0]) created = phone[0].c;
    }
  }
  return isBeforeReset(reset, date, created);
};

const resetNotice = (reset) => {
  const [y, m, d] = reset.date.split("-");
  return `Stock was reset to a fresh count on ${d}-${m}-${y} at ${reset.at.slice(11, 16)}. Stock before that day is not shown. On that day, Opening is the counted stock.`;
};

module.exports = { getStockReset, isBeforeReset, saleIsBeforeReset, resetNotice };
