// ADMIN ONLY: correct a payment that was entered wrongly on a saved bill (for example Rs.7980 taken against a Rs.7930 bill).
//
// One payment row of sales_credit_history is changed to the right Cash / UPI / Card amounts, and the bill's AmountPaid moves by
// the same difference, in ONE transaction. Nothing is deleted: the old and new amounts, the reason and the admin are kept
// for good in sale_payment_correction_log, and a line is added to the User Activity Log.
//
// Not corrected here:
//   - bills made on the mobile app (the phone, the shop and the day settlement all hold that money; use Mobile App -> App Invoices)
//   - marketing sales (their money is counted by Day Settlement)
//   - the zero-value "DS-" record of a Day Settlement
const pool = require("../config/db");
const { getISTTimestamp } = require("../utils/dateUtils");
const { logUserActivity } = require("../utils/logUserActivity");

const fail = (status, message) => Object.assign(new Error(message), { status });
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const rs = (n) => `Rs.${money(n).toFixed(2)}`;

let ready = null;
const ensureTable = () => {
  if (!ready) {
    ready = pool
      .query(
        `CREATE TABLE IF NOT EXISTS sale_payment_correction_log (
           correction_id INT NOT NULL AUTO_INCREMENT,
           sale_tracking_id VARCHAR(555) NOT NULL,
           final_sale_id INT DEFAULT NULL,
           invoice_number VARCHAR(200) DEFAULT NULL,
           history_id INT NOT NULL,
           admin_id INT NOT NULL,
           admin_name VARCHAR(255) DEFAULT NULL,
           reason VARCHAR(500) NOT NULL,
           cash_before DOUBLE NOT NULL DEFAULT 0, upi_before DOUBLE NOT NULL DEFAULT 0, card_before DOUBLE NOT NULL DEFAULT 0,
           cash_after DOUBLE NOT NULL DEFAULT 0, upi_after DOUBLE NOT NULL DEFAULT 0, card_after DOUBLE NOT NULL DEFAULT 0,
           paid_before DOUBLE NOT NULL DEFAULT 0, paid_after DOUBLE NOT NULL DEFAULT 0,
           paid_on DATETIME DEFAULT NULL,
           created_at DATETIME NOT NULL,
           PRIMARY KEY (correction_id),
           KEY idx_spc_tracking (sale_tracking_id),
           KEY idx_spc_created (created_at)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
      )
      .catch((e) => {
        ready = null;
        throw e;
      });
  }
  return ready;
};

const requireAdmin = async (db, adminId) => {
  const id = Number(adminId);
  if (!id) throw fail(403, "Only an admin can correct a payment.");
  const [[u]] = await db.query("SELECT user_id, name, role, isBlocked FROM users WHERE user_id = ?", [id]);
  if (!u || String(u.role).toLowerCase() !== "admin" || Number(u.isBlocked) === 1) {
    throw fail(403, "Only an admin can correct a payment.");
  }
  return u;
};

// Why this bill's payments cannot be corrected here, or null when they can.
const lockedReason = async (db, fs) => {
  if (!fs || !Number(fs.isActive)) return "This invoice was deleted.";
  if (/^DS-/i.test(String(fs.invoiceNumber || ""))) return "This is a Day Settlement record. Use Mobile App -> Day Settlement to change it.";
  const [[app]] = await db.query("SELECT app_invoice_id FROM app_invoices WHERE final_sale_tracking_id = ? LIMIT 1", [fs.sale_tracking_Id]).catch(() => [[null]]);
  if (app) return "This bill was made on the mobile app. Change it in Mobile App -> App Invoices.";
  const [[t]] = await db.query("SELECT MIN(sale_type) AS sale_type FROM sales WHERE sale_tracking_Id = ?", [fs.sale_tracking_Id]);
  if (t && t.sale_type === "marketing") return "This is a marketing sale. Its money is counted in Day Settlement.";
  return null;
};

const loadFinalSale = (db, { final_sale_id, sale_tracking_id }, lock = false) =>
  db
    .query(
      `SELECT id, sale_tracking_Id, invoiceNumber, TotalAmount, AmountPaid, FuelExpenses, VehcileServiceExpenses, OtherExpenses, isActive,
              DATE_FORMAT(DateofTransaction, '%Y-%m-%d') AS bill_date
       FROM final_sale WHERE ${final_sale_id ? "id = ?" : "sale_tracking_Id = ? AND isActive = 1"} LIMIT 1 ${lock ? "FOR UPDATE" : ""}`,
      [final_sale_id || sale_tracking_id]
    )
    .then(([[r]]) => r);

// ---- read: the bill, every payment taken on it, and the corrections made before
exports.load = async (req, res) => {
  try {
    const { admin_id, final_sale_id, sale_tracking_id } = req.body;
    await requireAdmin(pool, admin_id);
    await ensureTable();
    if (!final_sale_id && !sale_tracking_id) return res.status(400).json({ message: "Invoice is required" });
    const fs = await loadFinalSale(pool, { final_sale_id, sale_tracking_id });
    if (!fs) return res.status(404).json({ message: "Invoice not found" });

    const [payments] = await pool.query(
      `SELECT sales_credit_history_id AS id, DATE_FORMAT(creditedDate, '%Y-%m-%d %H:%i:%s') AS paid_on, amount, Cash, UPI, Card
       FROM sales_credit_history WHERE sale_tracking_Id = ? AND isActive = 1 ORDER BY creditedDate, sales_credit_history_id`,
      [fs.sale_tracking_Id]
    );
    const [history] = await pool.query(
      `SELECT correction_id, admin_name, reason, cash_before, upi_before, card_before, cash_after, upi_after, card_after, paid_before, paid_after,
              DATE_FORMAT(paid_on, '%Y-%m-%d %H:%i:%s') AS paid_on, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS at
       FROM sale_payment_correction_log WHERE sale_tracking_id = ? ORDER BY correction_id DESC LIMIT 20`,
      [fs.sale_tracking_Id]
    );
    const deductions = Number(fs.FuelExpenses || 0) + Number(fs.VehcileServiceExpenses || 0) + Number(fs.OtherExpenses || 0);
    const recorded = payments.reduce((t, p) => t + Number(p.amount), 0);
    res.json({
      invoice: {
        final_sale_id: fs.id, sale_tracking_id: fs.sale_tracking_Id, invoice_number: fs.invoiceNumber, bill_date: fs.bill_date,
        total: money(Number(fs.TotalAmount) - deductions), paid: money(fs.AmountPaid),
        balance: money(Number(fs.TotalAmount) - deductions - Number(fs.AmountPaid)),
        unlisted: money(Number(fs.AmountPaid) - recorded), // paid money that has no payment row (older bills)
      },
      payments: payments.map((p) => ({ ...p, amount: money(p.amount), Cash: money(p.Cash), UPI: money(p.UPI), Card: money(p.Card) })),
      history,
      locked: await lockedReason(pool, fs),
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message, error: error.message });
    console.error("adminPaymentCorrect.load:", error);
    res.status(500).json({ message: "Database error" });
  }
};

// ---- write: set one payment to the right amounts
exports.save = async (req, res) => {
  let conn;
  try {
    const { admin_id, final_sale_id, history_id, cash, upi, card, reason } = req.body;
    const admin = await requireAdmin(pool, admin_id);
    await ensureTable();
    const why = String(reason || "").trim();
    if (why.length < 3) throw fail(400, "Write the reason for this correction.");
    const nCash = money(cash), nUpi = money(upi), nCard = money(card);
    if (nCash < 0 || nUpi < 0 || nCard < 0) throw fail(400, "An amount cannot be negative.");
    if (!final_sale_id || !history_id) throw fail(400, "Invoice and payment are required.");

    conn = await pool.getConnection();
    await conn.beginTransaction();
    const fs = await loadFinalSale(conn, { final_sale_id }, true);
    const locked = await lockedReason(conn, fs);
    if (locked) throw fail(400, locked);

    const [[old]] = await conn.query(
      `SELECT sales_credit_history_id, amount, Cash, UPI, Card, DATE_FORMAT(creditedDate, '%Y-%m-%d %H:%i:%s') AS paid_on
       FROM sales_credit_history WHERE sales_credit_history_id = ? AND sale_tracking_Id = ? AND isActive = 1 FOR UPDATE`,
      [history_id, fs.sale_tracking_Id]
    );
    if (!old) throw fail(404, "That payment was not found on this invoice.");

    const newAmount = money(nCash + nUpi + nCard);
    const oldAmount = money(old.amount);
    if (Math.abs(newAmount - oldAmount) < 0.005 && Math.abs(nCash - money(old.Cash)) < 0.005 && Math.abs(nUpi - money(old.UPI)) < 0.005) {
      throw fail(400, "Nothing changed.");
    }
    const paidBefore = money(fs.AmountPaid);
    const paidAfter = money(paidBefore - oldAmount + newAmount);
    if (paidAfter < -0.005) throw fail(400, "That would make the bill's paid amount negative.");

    await conn.query(
      "UPDATE sales_credit_history SET amount = ?, Cash = ?, UPI = ?, Card = ?, isActive = ? WHERE sales_credit_history_id = ?",
      [newAmount, nCash, nUpi, nCard, newAmount > 0.004 ? 1 : 0, old.sales_credit_history_id]
    );
    const deductions = Number(fs.FuelExpenses || 0) + Number(fs.VehcileServiceExpenses || 0) + Number(fs.OtherExpenses || 0);
    const settled = paidAfter + 0.005 >= Number(fs.TotalAmount) - deductions ? 1 : 0;
    await conn.query("UPDATE final_sale SET AmountPaid = ?, isSettled = ? WHERE id = ?", [paidAfter, settled, fs.id]);
    await conn.query("UPDATE sales SET is_settled = ? WHERE sale_tracking_Id = ? AND isActive = 1", [settled, fs.sale_tracking_Id]);

    const [log] = await conn.query(
      `INSERT INTO sale_payment_correction_log (sale_tracking_id, final_sale_id, invoice_number, history_id, admin_id, admin_name, reason,
                                                cash_before, upi_before, card_before, cash_after, upi_after, card_after, paid_before, paid_after, paid_on, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [fs.sale_tracking_Id, fs.id, fs.invoiceNumber, old.sales_credit_history_id, admin.user_id, admin.name, why.slice(0, 500),
       money(old.Cash), money(old.UPI), money(old.Card), nCash, nUpi, nCard, paidBefore, paidAfter, old.paid_on, getISTTimestamp()]
    );
    await conn.commit();

    await logUserActivity({
      req,
      user_id: admin.user_id,
      action: `ADMIN PAYMENT CORRECTION - ${fs.invoiceNumber}: payment of ${old.paid_on} ${rs(oldAmount)} to ${rs(newAmount)}, bill paid ${rs(paidBefore)} to ${rs(paidAfter)}. Reason: ${why}`.slice(0, 245),
      reference_type: "sale_payment_correction",
      reference_id: log.insertId,
    });

    const balance = money(Number(fs.TotalAmount) - deductions - paidAfter);
    res.json({ message: "Payment corrected.", correction_id: log.insertId, paid_before: paidBefore, paid_after: paidAfter, balance });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    if (error.status) return res.status(error.status).json({ message: error.message, error: error.message });
    console.error("adminPaymentCorrect.save:", error);
    res.status(500).json({ message: "Database error. Nothing was changed." });
  } finally {
    if (conn) conn.release();
  }
};
