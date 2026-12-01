// A salesperson answers for the money of the shops they billed, as well as for what they were to hand over. So their
// total credit is three things:
//   office  - short at day settlements and on marketing bills, less what was paid extra (can be below zero)
//   shops   - what shops still owe on the bills this salesperson made
//   in hand - old dues they collected from shops that no day settlement has counted yet
// Money moves from "shops" to "in hand" when it is collected, and into "office" when a day is settled, so the total
// only goes down when the office actually receives it (or waives it off).

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Payments already taken into the settlement of a later day: { payment_id }.
const carriedIds = async (db, staffId = null) => {
  const [rows] = await db.query(
    `SELECT details FROM app_day_settlements
     WHERE ${staffId ? "staff_id = ? AND " : ""}invoice_count > 0 AND details LIKE '%"carried_payment_ids":[%'`,
    staffId ? [staffId] : []
  );
  const ids = new Set();
  for (const r of rows) {
    let det = null;
    try { det = typeof r.details === "string" ? JSON.parse(r.details) : r.details; } catch (e) { det = null; }
    if (!det || det.undone || !det.handover) continue;
    for (const id of (det.handover.expected || {}).carried_payment_ids || []) ids.add(Number(id));
  }
  return ids;
};

// Money collected from shops that no settlement has counted: not part of that day's own settlement (made before it was
// settled) and not carried into a later one. Payments from before day settlements began are left alone.
const uncountedCollections = async (db, staffId = null) => {
  try {
    const [rows] = await db.query(
      `SELECT p.payment_id, p.staff_id, p.shop_id, s.shop_name, p.total_amount AS amount,
              DATE_FORMAT(p.created_at, '%Y-%m-%d') AS date
       FROM app_payments p LEFT JOIN app_shops s ON s.shop_id = p.shop_id
       WHERE ${staffId ? "p.staff_id = ? AND " : ""}DATE(p.created_at) >= (SELECT MIN(f.settle_date) FROM app_day_settlements f)
         AND NOT EXISTS (SELECT 1 FROM app_day_settlements d WHERE d.staff_id = p.staff_id AND d.settle_date = DATE(p.created_at)
                         AND d.invoice_count > 0 AND d.settled_at >= p.created_at)
       ORDER BY p.payment_id`,
      staffId ? [staffId] : []
    );
    if (!rows.length) return [];
    const taken = await carriedIds(db, staffId);
    return rows.filter((r) => !taken.has(Number(r.payment_id))).map((r) => ({ ...r, amount: money(r.amount) }));
  } catch (e) {
    if (e.code === "ER_NO_SUCH_TABLE") return []; // the phone app has not been used yet
    throw e;
  }
};

module.exports = { carriedIds, uncountedCollections };
