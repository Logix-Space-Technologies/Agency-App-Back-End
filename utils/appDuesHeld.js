const pool = require("../config/db");
const { getISTDate } = require("./dateUtils");

// Money a salesperson took from shops (old dues, "collect dues" on the phone) that the office has not received yet.
//
// A payment is "counted" when a day settlement of its own date was made after it was taken (that settlement put it in
// the handover). A payment on a day that has no settlement (no bill that day, so the day cannot be settled), or taken
// after the last settlement of its day, stays with the salesperson until the office records it with "Receive dues cash"
// (a row in app_dues_handovers). Nothing here changes any bill or the books.
const CREATE_SQL = `CREATE TABLE IF NOT EXISTS app_dues_handovers (
  handover_id INT NOT NULL AUTO_INCREMENT,
  staff_id INT NOT NULL,
  up_to_payment_id INT NOT NULL,
  expected_cash DECIMAL(12,2) NOT NULL DEFAULT 0,
  expected_upi DECIMAL(12,2) NOT NULL DEFAULT 0,
  expected_card DECIMAL(12,2) NOT NULL DEFAULT 0,
  received_cash DECIMAL(12,2) NOT NULL DEFAULT 0,
  received_upi DECIMAL(12,2) NOT NULL DEFAULT 0,
  received_card DECIMAL(12,2) NOT NULL DEFAULT 0,
  difference DECIMAL(12,2) NOT NULL DEFAULT 0,
  payment_count INT NOT NULL DEFAULT 0,
  reason VARCHAR(300) DEFAULT NULL,
  created_by INT DEFAULT NULL,
  created_at DATETIME NOT NULL,
  undone TINYINT NOT NULL DEFAULT 0,
  undone_by INT DEFAULT NULL,
  undone_at DATETIME DEFAULT NULL,
  PRIMARY KEY (handover_id),
  KEY idx_dues_handover_staff (staff_id, undone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

// History is not counted: payments taken before the day this started were handled by the old way (the day settlements), and
// there is no record to tell which of them were handed over. The cut-off is saved once, on the first run: every payment made
// before that day is history; from that day on, money taken from shops is tracked here.
const META_SQL = `CREATE TABLE IF NOT EXISTS app_dues_meta (k VARCHAR(40) NOT NULL, v VARCHAR(60) NOT NULL, PRIMARY KEY (k)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
let ready = null;
const ensureTable = () => {
  if (!ready) {
    ready = (async () => {
      await pool.query(CREATE_SQL);
      await pool.query(META_SQL);
      await pool.query(
        "INSERT IGNORE INTO app_dues_meta (k, v) SELECT 'baseline_payment_id', COALESCE(MAX(payment_id), 0) FROM app_payments WHERE created_at < ?",
        [`${getISTDate()} 00:00:00`]
      );
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
};

// Payments up to this id were already received by a "Receive dues cash" entry. 0 when none (or no table yet).
const coveredUpTo = async (db, staffId) => {
  try {
    const [[r]] = await db.query("SELECT COALESCE(MAX(up_to_payment_id), 0) AS id FROM app_dues_handovers WHERE staff_id = ? AND undone = 0", [staffId]);
    return Number(r.id) || 0;
  } catch (e) {
    if (e.code === "ER_NO_SUCH_TABLE") return 0;
    throw e;
  }
};

// Payments still with the salesperson (oldest first), for one salesperson or everyone.
// settledDaysOnly: leave out payments of a day that still has unsettled bills; the day's settlement takes them in, so View Credit shows them after it.
const heldPayments = async (db, staffId = null, { settledDaysOnly = false } = {}) => {
  const [rows] = await db.query(
    `SELECT p.payment_id, p.staff_id, p.shop_id, s.shop_name, DATE_FORMAT(p.created_at, '%Y-%m-%d') AS paid_date,
            DATE_FORMAT(p.created_at, '%H:%i') AS paid_time, p.cash_amount, p.upi_amount, p.card_amount, p.total_amount
     FROM app_payments p LEFT JOIN app_shops s ON s.shop_id = p.shop_id
     WHERE ${staffId ? "p.staff_id = ? AND" : ""}
       p.payment_id > COALESCE((SELECT CAST(m.v AS UNSIGNED) FROM app_dues_meta m WHERE m.k = 'baseline_payment_id'), 0)
       AND p.payment_id > COALESCE((SELECT MAX(h.up_to_payment_id) FROM app_dues_handovers h WHERE h.staff_id = p.staff_id AND h.undone = 0), 0)
       AND NOT EXISTS (
         SELECT 1 FROM app_day_settlements d
         WHERE d.staff_id = p.staff_id AND d.settle_date = DATE(p.created_at) AND d.invoice_count > 0 AND d.settled_at >= p.created_at)
       ${settledDaysOnly ? `AND NOT EXISTS (
         SELECT 1 FROM app_invoices pi WHERE pi.staff_id = p.staff_id AND pi.invoice_date = DATE(p.created_at) AND pi.status = 'pending')` : ""}
     ORDER BY p.payment_id`,
    staffId ? [staffId] : []
  );
  return rows.map((r) => ({
    payment_id: r.payment_id, staff_id: r.staff_id, shop_name: r.shop_name || `Shop ${r.shop_id}`, paid_date: r.paid_date, paid_time: r.paid_time,
    cash: Number(r.cash_amount), upi: Number(r.upi_amount), card: Number(r.card_amount), total: Number(r.total_amount),
  }));
};

module.exports = { ensureTable, coveredUpTo, heldPayments };
