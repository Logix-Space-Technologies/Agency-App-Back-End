// ADMIN ONLY: edit a saved sale from Search Sales - add, change or remove products, change quantity, damage and price.
//
// Everything that a sale touched is brought in line with the edit, in ONE transaction (all or nothing):
//   - sales lines                  (added / changed / removed)
//   - stock                        (quantity, Damage_Qty, Loss_Qty) - only the DIFFERENCE between the old and the new lines
//   - stock_History                (one 'sale_edit' adjustment row per product; the original sale rows stay for audit)
//   - final_sale                   (TotalAmount, isSettled); payments are NOT changed, the balance follows from the total
//   - sale_edit_log                (permanent, before / after of every edit) + user_activity_log (one line pointing at it)
//
// Not editable here (each has its own screen, and editing it here would put books and phone out of step):
//   - bills made on the mobile app (Mobile App -> App Invoices: Edit invoice / Change item / Delete bill)
//   - the zero-value "DS-" record that carries a Day Settlement's damage and loss
const pool = require("../config/db");
const { getISTTimestamp } = require("../utils/dateUtils");
const { logUserActivity } = require("../utils/logUserActivity");
const { assertFreeStock, stockRefusal } = require("../utils/stockGuard");
const { saleIsBeforeReset } = require("../utils/stockReset");

const fail = (status, message) => Object.assign(new Error(message), { status });
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const rs = (n) => `Rs.${money(n).toFixed(2)}`;

// Created the first time it is needed, so nothing has to be run on the database by hand.
let ready = null;
const ensureTable = () => {
  if (!ready) {
    ready = pool
      .query(
        `CREATE TABLE IF NOT EXISTS sale_edit_log (
           edit_id INT NOT NULL AUTO_INCREMENT,
           sale_tracking_id VARCHAR(555) NOT NULL,
           final_sale_id INT DEFAULT NULL,
           invoice_number VARCHAR(200) DEFAULT NULL,
           admin_id INT NOT NULL,
           admin_name VARCHAR(255) DEFAULT NULL,
           reason VARCHAR(500) NOT NULL,
           summary VARCHAR(1000) DEFAULT NULL,
           total_before DOUBLE NOT NULL DEFAULT 0,
           total_after DOUBLE NOT NULL DEFAULT 0,
           amount_paid DOUBLE NOT NULL DEFAULT 0,
           before_json LONGTEXT,
           after_json LONGTEXT,
           stock_json LONGTEXT,
           created_at DATETIME NOT NULL,
           PRIMARY KEY (edit_id),
           KEY idx_sel_tracking (sale_tracking_id),
           KEY idx_sel_created (created_at)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
      )
      .catch((e) => {
        ready = null;
        throw e;
      });
  }
  return ready;
};

// Only an active admin may use any of this. (The web console has no token; the id comes from the signed-in page.)
const requireAdmin = async (db, adminId) => {
  const id = Number(adminId);
  if (!id) throw fail(403, "Only an admin can edit an invoice.");
  const [[u]] = await db.query("SELECT user_id, name, role, isBlocked FROM users WHERE user_id = ?", [id]);
  if (!u || String(u.role).toLowerCase() !== "admin" || Number(u.isBlocked) === 1) {
    throw fail(403, "Only an admin can edit an invoice.");
  }
  return u;
};

// Why this sale cannot be edited here, or null when it can.
const lockedReason = async (db, fs, lines) => {
  if (!fs || !Number(fs.isActive)) return "This invoice was deleted.";
  if (/^DS-/i.test(String(fs.invoiceNumber || ""))) return "This is a Day Settlement record. Use Mobile App -> Day Settlement (Undo day) to change it.";
  const [[app]] = await db.query("SELECT app_invoice_id FROM app_invoices WHERE final_sale_tracking_id = ? LIMIT 1", [fs.sale_tracking_Id]).catch(() => [[null]]);
  if (app) return "This bill was made on the mobile app. Change it in Mobile App -> App Invoices (Edit invoice, Change item or Delete bill).";
  if (!lines.length) return "This invoice has no products.";
  return null;
};

// What one sale line takes out of stock. A direct / wholesale line takes (quantity - damaged); the damaged pieces stay in the
// shelf count but are marked damaged. A marketing line takes the whole quantity and also records its damage and loss.
const effectOf = (saleType, qty, damaged, loss) => {
  const q = Number(qty) || 0;
  const d = Number(damaged) || 0;
  const l = Number(loss) || 0;
  if (saleType === "marketing") return { qty: -q, damage: d, loss: l };
  return { qty: -(q - d), damage: d, loss: 0 };
};

const listLines = async (db, trackingId, lock = false) => {
  const [rows] = await db.query(
    `SELECT s.sale_id, s.sale_type, s.marketing_staff_id, s.product_id, s.price_id, s.quantity_sold, s.amount_received,
            s.damaged_count, s.loss_count, s.is_settled, s.is_price_changed, DATE_FORMAT(s.sale_date, '%Y-%m-%d') AS sale_date, p.product_name
     FROM sales s JOIN products p ON p.product_id = s.product_id
     WHERE s.sale_tracking_Id = ? AND s.isActive = 1 ORDER BY s.sale_id ${lock ? "FOR UPDATE" : ""}`,
    [trackingId]
  );
  return rows.map((r) => {
    const sold = Number(r.quantity_sold) - Number(r.damaged_count);
    return { ...r, unit_price: sold > 0 ? money(Number(r.amount_received) / sold) : 0 };
  });
};

// ---- read: the invoice as it stands, the products that can be added, and the edits made before
exports.load = async (req, res) => {
  try {
    const { admin_id, sale_tracking_id } = req.body;
    await requireAdmin(pool, admin_id);
    await ensureTable();
    if (!sale_tracking_id) return res.status(400).json({ message: "Invoice is required" });

    const [[fs]] = await pool.query(
      `SELECT f.id, f.sale_tracking_Id, f.invoiceNumber, f.TotalAmount, f.AmountPaid, f.isSettled, f.isGstBilling, f.isActive,
              DATE_FORMAT(f.DateofTransaction, '%Y-%m-%d') AS date, f.UserId
       FROM final_sale f WHERE f.sale_tracking_Id = ? ORDER BY f.isActive DESC, f.id DESC LIMIT 1`,
      [sale_tracking_id]
    );
    if (!fs) return res.status(404).json({ message: "Invoice not found" });
    const lines = await listLines(pool, sale_tracking_id);
    const locked = await lockedReason(pool, fs, lines);
    const saleType = lines[0] ? lines[0].sale_type : null;

    // Products with their price on the sale date and what is sellable now.
    const [products] = await pool.query(
      `SELECT p.product_id, p.product_name, pp.price_id, pp.direct_selling_price, pp.whole_sale_price, pp.marketing_selling_price,
              COALESCE(st.sellable, 0) AS sellable
       FROM products p
       LEFT JOIN product_prices pp ON pp.price_id = (
         SELECT x.price_id FROM product_prices x WHERE x.product_id = p.product_id AND x.isActive = 1 AND x.effective_date <= ?
         ORDER BY x.effective_date DESC, x.price_id DESC LIMIT 1)
       LEFT JOIN (SELECT product_id, SUM(quantity - COALESCE(Damage_Qty, 0)) AS sellable FROM stock WHERE isActive = 1 GROUP BY product_id) st
              ON st.product_id = p.product_id
       WHERE p.isActive = 1 ORDER BY p.product_name`,
      [fs.date]
    );
    const priceKey = saleType === "direct" ? "direct_selling_price" : saleType === "marketing" ? "marketing_selling_price" : "whole_sale_price";
    const list = products
      .filter((p) => p.price_id)
      .map((p) => ({ product_id: p.product_id, product_name: p.product_name, price: money(p[priceKey]), sellable: Number(p.sellable) }));

    const [[party]] = await pool.query(
      `SELECT CASE WHEN ? = 'marketing' THEN (SELECT name FROM users WHERE user_id = ?) ELSE (SELECT Name FROM Customers WHERE id = ?) END AS name`,
      [saleType, fs.UserId, fs.UserId]
    );
    const [history] = await pool.query(
      `SELECT edit_id, admin_name, reason, summary, total_before, total_after, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS at
       FROM sale_edit_log WHERE sale_tracking_id = ? ORDER BY edit_id DESC LIMIT 10`,
      [sale_tracking_id]
    );
    res.json({
      invoice: {
        sale_tracking_id: fs.sale_tracking_Id, final_sale_id: fs.id, invoice_number: fs.invoiceNumber, date: fs.date,
        party: party ? party.name : null, sale_type: saleType, total: money(fs.TotalAmount), paid: money(fs.AmountPaid),
        gst: !!fs.isGstBilling,
      },
      locked,
      lines: lines.map((l) => ({
        sale_id: l.sale_id, product_id: l.product_id, product_name: l.product_name, quantity: Number(l.quantity_sold),
        damaged: Number(l.damaged_count), loss: Number(l.loss_count), unit_price: l.unit_price, amount: money(l.amount_received),
      })),
      products: list,
      history,
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message, error: error.message });
    console.error("adminSaleEdit.load:", error);
    res.status(500).json({ message: "Database error" });
  }
};

// ---- write
// body: { admin_id, sale_tracking_id, reason, lines: [{ sale_id | null, product_id, quantity, damaged_count, unit_price }] }
// A saved line that is not in `lines` is removed; a line without sale_id is added.
exports.save = async (req, res) => {
  let conn;
  try {
    const { admin_id, sale_tracking_id, reason, lines: wanted } = req.body;
    const admin = await requireAdmin(pool, admin_id);
    await ensureTable();

    const why = String(reason || "").trim();
    if (why.length < 3) throw fail(400, "Write the reason for this edit.");
    if (!sale_tracking_id) throw fail(400, "Invoice is required.");
    if (!Array.isArray(wanted) || !wanted.length) throw fail(400, "An invoice needs at least one product. To remove the whole invoice use Delete All.");

    // validate what was asked for
    const seen = new Set();
    const asked = wanted.map((w) => {
      const productId = Number(w.product_id);
      const quantity = Number(w.quantity);
      const damaged = Number(w.damaged_count || 0);
      const price = Number(w.unit_price);
      if (!productId) throw fail(400, "Choose a product for every line.");
      if (!Number.isInteger(quantity) || quantity <= 0) throw fail(400, "Quantity must be a whole number above zero.");
      if (!Number.isInteger(damaged) || damaged < 0 || damaged > quantity) throw fail(400, "Damaged must be a whole number from 0 up to the quantity.");
      if (!Number.isFinite(price) || price < 0) throw fail(400, "Price cannot be negative.");
      if (seen.has(productId)) throw fail(400, "A product can be on the invoice only once. Add the quantities together.");
      seen.add(productId);
      return { sale_id: w.sale_id ? Number(w.sale_id) : null, product_id: productId, quantity, damaged, price };
    });

    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[fs]] = await conn.query("SELECT * FROM final_sale WHERE sale_tracking_Id = ? AND isActive = 1 FOR UPDATE", [sale_tracking_id]);
    if (!fs) throw fail(404, "Invoice not found.");
    const before = await listLines(conn, sale_tracking_id, true);
    const locked = await lockedReason(conn, fs, before);
    if (locked) throw fail(400, locked);

    const saleType = before[0].sale_type;
    const staffId = before[0].marketing_staff_id;
    const saleDate = before[0].sale_date;
    const isSettledLine = before[0].is_settled;
    const byId = new Map(before.map((l) => [Number(l.sale_id), l]));
    for (const a of asked) {
      if (a.sale_id && !byId.has(a.sale_id)) throw fail(400, "An invoice line has changed since you opened it. Close this window and open the invoice again.");
    }
    // returns already made on this invoice: the sold quantity may not go below what was returned
    const [rets] = await conn.query(
      "SELECT product_id, SUM(returned_quantity) AS r FROM direct_sale_return WHERE sale_tracking_Id = ? GROUP BY product_id",
      [sale_tracking_id]
    ).catch(() => [[]]);
    const returned = new Map(rets.map((r) => [Number(r.product_id), Number(r.r)]));

    // price row of every product on the invoice: kept for lines that keep their product, looked up for new / changed ones
    const priceFor = async (productId) => {
      const [[p]] = await conn.query(
        `SELECT price_id, direct_selling_price, whole_sale_price, marketing_selling_price FROM product_prices
         WHERE product_id = ? AND isActive = 1 AND effective_date <= ? ORDER BY effective_date DESC, price_id DESC LIMIT 1`,
        [productId, saleDate]
      );
      if (!p) throw fail(400, "This product has no price on the invoice date. Add its price first.");
      const list = saleType === "direct" ? p.direct_selling_price : saleType === "marketing" ? p.marketing_selling_price : p.whole_sale_price;
      return { price_id: p.price_id, list: Number(list) };
    };

    // ---- the plan: what each product's stock must change by
    const net = new Map(); // product_id -> { qty, damage, loss }
    const bump = (productId, e, sign) => {
      const n = net.get(productId) || { qty: 0, damage: 0, loss: 0 };
      n.qty += sign * e.qty; n.damage += sign * e.damage; n.loss += sign * e.loss;
      net.set(productId, n);
    };
    for (const l of before) bump(Number(l.product_id), effectOf(saleType, l.quantity_sold, l.damaged_count, l.loss_count), -1);

    const plan = [];
    for (const a of asked) {
      const old = a.sale_id ? byId.get(a.sale_id) : null;
      const sameProduct = old && Number(old.product_id) === a.product_id;
      const loss = sameProduct ? Number(old.loss_count) : 0;
      if (a.quantity < (returned.get(a.product_id) || 0)) {
        throw fail(400, `${old ? old.product_name : "This product"}: ${returned.get(a.product_id)} were already returned on this invoice, so the quantity cannot be lower than that.`);
      }
      const px = sameProduct && old.price_id ? { price_id: old.price_id, list: null } : await priceFor(a.product_id);
      const amount = money((a.quantity - a.damaged) * a.price);
      plan.push({ ...a, old, loss, price_id: px.price_id, list: px.list, amount });
      bump(a.product_id, effectOf(saleType, a.quantity, a.damaged, loss), +1);
    }
    for (const a of plan) {
      if (a.old && Number(a.old.product_id) === a.product_id) {
        // price flag: changed when it is not the list price any more (list price known only for new rows; keep the old flag otherwise)
        a.priceChanged = Math.abs(a.price - a.old.unit_price) > 0.001 ? 1 : Number(a.old.is_price_changed) || 0;
      } else {
        a.priceChanged = a.list != null && Math.abs(a.price - a.list) > 0.001 ? 1 : 0;
      }
    }
    const removed = before.filter((l) => !plan.some((a) => a.sale_id === Number(l.sale_id)));

    // ---- stock: refuse when it would go below what is sellable, then apply only the difference
    const needs = [];
    for (const [productId, n] of net) {
      const sellableChange = n.qty - n.damage; // what the shelf's sellable count moves by
      if (sellableChange < 0) needs.push({ product_id: productId, quantity: -sellableChange });
    }
    // A sale from before a stock reset is corrected in the books only; its pieces never move stock.
    const counted = await saleIsBeforeReset(conn, sale_tracking_id, saleDate);
    if (!counted) await assertFreeStock(conn, needs);

    const stockMoves = [];
    for (const [productId, n] of counted ? [] : [...net.entries()].sort((a, b) => a[0] - b[0])) {
      if (!n.qty && !n.damage && !n.loss) continue;
      const [rows] = await conn.query("SELECT stock_id, quantity, Damage_Qty, Loss_Qty FROM stock WHERE product_id = ? AND isActive = 1 ORDER BY stock_id LIMIT 1 FOR UPDATE", [productId]);
      if (!rows.length) throw fail(400, "This product has no stock record. Add the purchase first.");
      const st = rows[0];
      await conn.query(
        "UPDATE stock SET quantity = quantity + ?, Damage_Qty = GREATEST(0, Damage_Qty + ?), Loss_Qty = GREATEST(0, Loss_Qty + ?) WHERE stock_id = ?",
        [n.qty, n.damage, n.loss, st.stock_id]
      );
      if (n.qty) {
        await conn.query(
          "INSERT INTO stock_History (stock_Id, Qty, stock_type, AddedDate, AddedBy, CreditOrDebit, ReferenceInvoiceOrSale) VALUES (?, ?, 'sale_edit', ?, ?, ?, ?)",
          [st.stock_id, n.qty, getISTTimestamp(), admin.user_id, n.qty > 0 ? "credit" : "debit", sale_tracking_id]
        );
      }
      const [[nm]] = await conn.query("SELECT product_name FROM products WHERE product_id = ?", [productId]);
      stockMoves.push({
        product_id: productId, product_name: nm ? nm.product_name : String(productId),
        qty_change: n.qty, damage_change: n.damage, loss_change: n.loss,
        quantity_before: Number(st.quantity), quantity_after: Number(st.quantity) + n.qty,
      });
    }

    // ---- sales lines
    for (const l of removed) await conn.query("UPDATE sales SET isActive = 0 WHERE sale_id = ?", [l.sale_id]);
    const afterIds = [];
    for (const a of plan) {
      if (a.old) {
        await conn.query(
          `UPDATE sales SET product_id = ?, price_id = ?, quantity_sold = ?, damaged_count = ?, loss_count = ?, amount_received = ?, is_price_changed = ? WHERE sale_id = ?`,
          [a.product_id, a.price_id, a.quantity, a.damaged, a.loss, a.amount, a.priceChanged, a.old.sale_id]
        );
        afterIds.push(a.old.sale_id);
      } else {
        const [ins] = await conn.query(
          `INSERT INTO sales (sale_type, marketing_staff_id, product_id, price_id, quantity_sold, amount_received, is_credit, sale_tracking_Id,
                              sale_date, damaged_count, is_settled, loss_count, is_price_changed, isActive)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, 1)`,
          [saleType, staffId, a.product_id, a.price_id, a.quantity, a.amount, sale_tracking_id, saleDate, a.damaged, isSettledLine, a.priceChanged]
        );
        afterIds.push(ins.insertId);
      }
    }

    // ---- totals: recomputed from the lines, never patched
    const [[{ total }]] = await conn.query("SELECT COALESCE(SUM(amount_received), 0) AS total FROM sales WHERE sale_tracking_Id = ? AND isActive = 1", [sale_tracking_id]);
    const totalAfter = money(total);
    const deductions = Number(fs.FuelExpenses || 0) + Number(fs.VehcileServiceExpenses || 0) + Number(fs.OtherExpenses || 0);
    const paid = Number(fs.AmountPaid || 0);
    const settled = paid + 0.005 >= totalAfter - deductions ? 1 : 0;
    await conn.query("UPDATE final_sale SET TotalAmount = ?, isSettled = ? WHERE id = ?", [totalAfter, settled, fs.id]);
    if (saleType !== "marketing") await conn.query("UPDATE sales SET is_settled = ? WHERE sale_tracking_Id = ? AND isActive = 1", [settled, sale_tracking_id]);

    // ---- the special log entry
    const after = await listLines(conn, sale_tracking_id);
    const slim = (rows) => rows.map((r) => ({
      product_id: r.product_id, product: r.product_name, qty: Number(r.quantity_sold), damaged: Number(r.damaged_count),
      unit_price: r.unit_price, amount: money(r.amount_received),
    }));
    const changes = [];
    const [nameRows] = await conn.query("SELECT product_id, product_name FROM products WHERE product_id IN (?)", [plan.map((a) => a.product_id)]);
    const nameOf = new Map(nameRows.map((n) => [Number(n.product_id), n.product_name]));
    for (const a of plan) {
      if (!a.old) changes.push(`added ${a.quantity} x ${nameOf.get(a.product_id)}`);
      else if (Number(a.old.product_id) !== a.product_id) changes.push(`${a.old.product_name} -> ${nameOf.get(a.product_id)}`);
      else if (Number(a.old.quantity_sold) !== a.quantity || Number(a.old.damaged_count) !== a.damaged || Math.abs(a.old.unit_price - a.price) > 0.001) {
        changes.push(`${a.old.product_name} ${a.old.quantity_sold}->${a.quantity}`);
      }
    }
    for (const l of removed) changes.push(`removed ${l.product_name}`);
    const summary = `${changes.length ? changes.join("; ") : "no line changed"}. Total ${rs(fs.TotalAmount)} -> ${rs(totalAfter)}. Reason: ${why}`.slice(0, 1000);
    const [log] = await conn.query(
      `INSERT INTO sale_edit_log (sale_tracking_id, final_sale_id, invoice_number, admin_id, admin_name, reason, summary, total_before, total_after, amount_paid,
                                  before_json, after_json, stock_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [sale_tracking_id, fs.id, fs.invoiceNumber, admin.user_id, admin.name, why.slice(0, 500), summary, money(fs.TotalAmount), totalAfter, paid,
       JSON.stringify(slim(before)), JSON.stringify(slim(after)), JSON.stringify(stockMoves), getISTTimestamp()]
    );
    await conn.commit();

    await logUserActivity({
      req,
      user_id: admin.user_id,
      action: `ADMIN INVOICE EDIT - ${fs.invoiceNumber}: total ${rs(fs.TotalAmount)} to ${rs(totalAfter)}, ${changes.length} change(s). Reason: ${why}`.slice(0, 245),
      reference_type: "sale_edit",
      reference_id: log.insertId,
    });

    res.json({
      message: "Invoice updated. Stock, stock history and totals are adjusted.",
      edit_id: log.insertId,
      total_before: money(fs.TotalAmount),
      total_after: totalAfter,
      paid: money(paid),
      balance: money(totalAfter - paid),
      overpaid: paid > totalAfter + 0.005 ? money(paid - totalAfter) : 0,
      stock: stockMoves,
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    if (stockRefusal(res, error)) return;
    if (error.status) return res.status(error.status).json({ message: error.message, error: error.message });
    console.error("adminSaleEdit.save:", error);
    res.status(500).json({ message: "Database error. Nothing was changed." });
  } finally {
    if (conn) conn.release();
  }
};

// ---- log detail, for the User Activity Log
exports.logDetail = async (editId) => {
  await ensureTable();
  const [[r]] = await pool.query(
    `SELECT edit_id, sale_tracking_id, invoice_number, admin_name, reason, summary, total_before, total_after, amount_paid,
            before_json, after_json, stock_json, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at
     FROM sale_edit_log WHERE edit_id = ?`,
    [editId]
  );
  if (!r) return null;
  const parse = (s) => { try { return JSON.parse(s); } catch (e) { return []; } };
  return { ...r, before: parse(r.before_json), after: parse(r.after_json), stock: parse(r.stock_json), before_json: undefined, after_json: undefined, stock_json: undefined };
};
