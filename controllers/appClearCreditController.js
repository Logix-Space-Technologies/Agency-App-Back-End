const pool = require("../config/db");
const { logUserActivity } = require("../utils/logUserActivity");
const { getISTTimestamp, getISTDate } = require("../utils/dateUtils");
const { ensureWaiveTable } = require("../utils/appWaive");
const { ensureTable: ensureDuesHandovers, heldPayments } = require("../utils/appDuesHeld");
const waive = require("./appWaiveController");
const { openCreditInvoices } = require("../utils/appDues");

// "Clear the credit up to a date": the office settled everything up to a cut-off day outside the system, so from the next day the
// system should only show new credit. It uses the same waive-off records as one-by-one waive-offs (so the phone, View Credit and the
// history already understand them), tied together as one run that can be put back with a single Revoke.
//   - the salesperson's own credit dated on or before the cut-off (cash short, stock charged, marketing bill credit) is waived off;
//   - money taken from shops on or before the cut-off and still with the salesperson is recorded as received;
//   - the shops' own unpaid bills (shop credit) are left alone.

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fail = (status, message) => Object.assign(new Error(message), { status });
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const dmy = (s) => String(s).split("-").reverse().join("-");

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS app_credit_clearances (
  run_id INT NOT NULL AUTO_INCREMENT,
  cutoff_date DATE NOT NULL,
  note VARCHAR(300) NOT NULL,
  staff_count INT NOT NULL DEFAULT 0,
  waived_total DECIMAL(12,2) NOT NULL DEFAULT 0,
  held_total DECIMAL(12,2) NOT NULL DEFAULT 0,
  waive_batches TEXT,
  handover_ids TEXT,
  summary MEDIUMTEXT,
  created_by INT DEFAULT NULL,
  created_at DATETIME NOT NULL,
  reversed TINYINT NOT NULL DEFAULT 0,
  reversed_by INT DEFAULT NULL,
  reversed_at DATETIME DEFAULT NULL,
  reverse_reason VARCHAR(300) DEFAULT NULL,
  PRIMARY KEY (run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
let ready = null;
const addColumn = (sql) => pool.query(sql).catch((e) => { if (e.code !== "ER_DUP_FIELDNAME") throw e; });
const ensureTable = () => {
  if (!ready) {
    ready = pool.query(CREATE_SQL)
      .then(() => addColumn("ALTER TABLE app_credit_clearances ADD COLUMN shop_total DECIMAL(12,2) NOT NULL DEFAULT 0"))
      .then(() => addColumn("ALTER TABLE app_credit_clearances ADD COLUMN shop_snapshot LONGTEXT"))
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
};

const requireAdmin = async (db, adminId) => {
  const id = Number(adminId);
  if (!id) throw fail(403, "Only an admin can clear credit.");
  const [[u]] = await db.query("SELECT user_id, name, role, isBlocked FROM users WHERE user_id = ?", [id]);
  if (!u || String(u.role).toLowerCase() !== "admin" || Number(u.isBlocked) === 1) throw fail(403, "Only an admin can clear credit.");
  return u;
};

// Shops' unpaid bills dated on or before the cut-off, with what the office needs to collect them by hand.
const shopBills = async (db, cutoff) => {
  const open = (await openCreditInvoices(db, {})).filter((r) => r.ymd <= cutoff && Number(r.owed) > 0.004);
  if (!open.length) return [];
  const ids = open.map((r) => r.app_invoice_id);
  const info = new Map();
  for (let k = 0; k < ids.length; k += 1000) {
    const [rows] = await db.query(
      `SELECT i.app_invoice_id, i.invoice_no, i.total_amount, s.shop_name, s.phone, r.route_name, u.name AS staff_name
       FROM app_invoices i JOIN app_shops s ON s.shop_id = i.shop_id
       LEFT JOIN app_routes r ON r.route_id = s.route_id LEFT JOIN users u ON u.user_id = i.staff_id
       WHERE i.app_invoice_id IN (?)`,
      [ids.slice(k, k + 1000)]
    );
    rows.forEach((x) => info.set(x.app_invoice_id, x));
  }
  return open
    .map((r) => {
      const x = info.get(r.app_invoice_id) || {};
      return {
        app_invoice_id: r.app_invoice_id, invoice_no: x.invoice_no || String(r.app_invoice_id), date: r.ymd, shop_id: r.shop_id, shop_name: x.shop_name || `Shop ${r.shop_id}`,
        phone: x.phone || "", route_name: x.route_name || "", staff_id: r.staff_id, staff_name: x.staff_name || "", total: money(x.total_amount), owed: money(r.owed),
        status: r.status, tracking: r.final_sale_tracking_id || null,
      };
    })
    .sort((a, b) => a.route_name.localeCompare(b.route_name) || a.shop_name.localeCompare(b.shop_name) || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
};

// What would be cleared for every salesperson. `db` may be a transaction connection.
const plan = async (db, cutoff, includeShops = false, cancelExtra = false) => {
  // Everything is read once for all salespeople (not once per salesperson), so this stays quick with many people and records.
  const [due, held, extraItems, shops] = await Promise.all([
    waive.allShortages(db), heldPayments(db, null), waive.allExtraPaidItems(db), includeShops ? shopBills(db, cutoff) : Promise.resolve([]),
  ]);
  const extra = {};
  for (const e of extraItems) extra[e.staff_id] = money((extra[e.staff_id] || 0) + e.amount);
  // Money paid over what was due, dated on or before the cut-off: cancelled too when asked, so it does not cancel the credit of later days.
  const extraOld = cancelExtra ? extraItems.filter((e) => e.date <= cutoff) : [];

  const owedItems = due.filter((x) => x.owed > 0.004);
  const ids = new Set();
  owedItems.filter((x) => x.date <= cutoff).forEach((x) => ids.add(x.staff_id));
  const heldOld = held.filter((p) => p.paid_date <= cutoff);
  heldOld.forEach((p) => ids.add(p.staff_id));
  shops.forEach((b) => ids.add(b.staff_id));
  extraOld.forEach((e) => ids.add(e.staff_id));
  const [names] = ids.size ? await db.query("SELECT user_id, name FROM users WHERE user_id IN (?)", [[...ids]]) : [[]];
  const nameOf = new Map(names.map((u) => [u.user_id, u.name]));
  const rows = [];
  for (const sid of ids) {
    // The same figures a single waive-off uses: unpaid lines, less money paid extra on other days.
    const mine = owedItems.filter((x) => x.staff_id === sid);
    const excessAmt = extra[sid] || 0;
    const d = { items: mine, excess: excessAmt, net: Math.max(0, money(mine.reduce((t, x) => t + x.owed, 0) - excessAmt)) };
    const old = d.items.filter((x) => x.date <= cutoff).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || (a.kind === "cash_short" ? -1 : 0));
    // Paid-extra money offsets credit, so no more than the net can be waived off (same rule as a single waive-off).
    // Cancelling the old paid-extra as well means all the old credit can be cleared, not just what is left after setting the extra against it.
    let left = cancelExtra ? Infinity : d.net;
    const take = [];
    for (const it of old) {
      if (left <= 0.004) break;
      const t = money(Math.min(it.owed, left));
      left = money(left - t);
      take.push({ ...it, take: t });
    }
    const cancel = extraOld.filter((e) => e.staff_id === sid).map((e) => ({ ...e, take: -e.amount }));
    const sum = (kind) => money(take.filter((x) => x.kind === kind).reduce((t, x) => t + x.take, 0));
    const heldRows = heldOld.filter((p) => p.staff_id === sid);
    const oldOwed = money(old.reduce((t, x) => t + x.owed, 0));
    const waived = money(take.reduce((t, x) => t + x.take, 0));
    const myShops = shops.filter((b) => b.staff_id === sid);
    rows.push({
      shop_total: money(myShops.reduce((t, b) => t + b.owed, 0)), shop_bills: myShops.length, shop_list: myShops,
      staff_id: sid, name: nameOf.get(sid) || `Staff ${sid}`,
      cash_short: sum("cash_short"), stock_charged: sum("stock_charged"), marketing_credit: sum("marketing_credit"),
      waive_total: waived, not_cleared: money(oldOwed - waived), held_total: money(heldRows.reduce((t, p) => t + p.total, 0)), held_count: heldRows.length,
      cancel_total: money(cancel.reduce((t, c) => t + c.amount, 0)), cancel_list: cancel,
      paid_extra: money(d.excess - cancel.reduce((t, c) => t + c.amount, 0)), after: money(d.items.filter((x) => x.date > cutoff).reduce((t, x) => t + x.owed, 0)),
      items: take, held: heldRows,
    });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  const tot = (k) => money(rows.reduce((t, r) => t + r[k], 0));
  return {
    rows, shops,
    totals: {
      staff: rows.length, cancel_total: tot("cancel_total"), waive_total: tot("waive_total"), held_total: tot("held_total"), not_cleared: tot("not_cleared"),
      shop_total: tot("shop_total"), shop_bills: shops.length, shop_count: new Set(shops.map((b) => b.shop_id)).size,
    },
  };
};

const strip = (p) => ({ ...p, shops: undefined, rows: p.rows.map(({ items, held, shop_list, cancel_list, ...r }) => ({ ...r, lines: items.length, held_payments: held.length })) });

exports.preview = async (req, res) => {
  try {
    await requireAdmin(pool, req.body.userId);
    await ensureWaiveTable();
    await ensureDuesHandovers();
    const cutoff = req.body.cutoff;
    if (!isDate(cutoff)) throw fail(400, "Choose the last day to clear (all credit up to and including it)");
    if (cutoff >= getISTDate()) throw fail(400, "The last day to clear must be before today");
    res.json({ cutoff, ...strip(await plan(pool, cutoff, req.body.include_shops === true, req.body.cancel_extra === true)) });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("clear credit preview error:", error);
    res.status(500).json({ message: `Could not work out what would be cleared: ${error.message}` });
  }
};

exports.apply = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const admin = await requireAdmin(pool, req.body.userId);
    await ensureTable();
    await ensureWaiveTable();
    await ensureDuesHandovers();
    const cutoff = req.body.cutoff;
    const note = String(req.body.note || "").trim().slice(0, 200);
    if (!isDate(cutoff)) throw fail(400, "Choose the last day to clear");
    if (cutoff >= getISTDate()) throw fail(400, "The last day to clear must be before today");
    if (note.length < 3) throw fail(400, "Write a note, for example who settled it and how");
    await connection.beginTransaction();
    // Nobody else changes these salesperson days or payments while this runs.
    await connection.query("SELECT settlement_id FROM app_day_settlements FOR UPDATE");
    const includeShops = req.body.include_shops === true;
    const cancelExtra = req.body.cancel_extra === true;
    const p = await plan(connection, cutoff, includeShops, cancelExtra);
    const asked = req.body.expect || {};
    if (Math.abs(money(asked.waive_total) - p.totals.waive_total) > 0.005 || Math.abs(money(asked.held_total) - p.totals.held_total) > 0.005
      || (includeShops && Math.abs(money(asked.shop_total) - p.totals.shop_total) > 0.005)
      || (cancelExtra && Math.abs(money(asked.cancel_total) - p.totals.cancel_total) > 0.005)) {
      throw fail(409, "The figures changed since you looked. Press Preview again and check them.");
    }
    if (!p.rows.length && !p.shops.length) throw fail(400, "There is nothing to clear up to that day.");

    const now = getISTTimestamp();
    const reason = `Settled separately up to ${dmy(cutoff)}: ${note}`.slice(0, 300);
    const runTag = Date.now().toString(36).toUpperCase();
    const batches = [];
    const handovers = [];
    for (const r of p.rows) {
      if (r.items.length) {
        const batch = `W${runTag}${String(r.staff_id).padStart(3, "0")}`;
        batches.push(batch);
        for (const it of r.items) {
          await connection.query(
            `INSERT INTO app_waive_offs (batch_id, kind, staff_id, settlement_id, tracking, amount, reason, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [batch, it.kind, r.staff_id, it.settlement_id, it.tracking || null, it.take, reason, admin.user_id, now]
          );
          if (it.kind === "stock_charged" || it.kind === "marketing_credit") await waive.markPaid(connection, it.tracking, it.take);
        }
      }
      if (r.cancel_list.length) {
        // Money the salesperson paid over what was due: put back to what was due (a negative waive-off, so Revoke restores it).
        const batch = `W${runTag}${String(r.staff_id).padStart(3, "0")}X`;
        batches.push(batch);
        for (const c of r.cancel_list) {
          if (c.kind === "day") {
            await connection.query(
              `INSERT INTO app_waive_offs (batch_id, kind, staff_id, settlement_id, amount, reason, created_by, created_at) VALUES (?, 'cash_short', ?, ?, ?, ?, ?, ?)`,
              [batch, r.staff_id, c.settlement_id, c.take, reason, admin.user_id, now]
            );
          } else if (c.tracking) {
            await connection.query(
              `INSERT INTO app_waive_offs (batch_id, kind, staff_id, tracking, amount, reason, created_by, created_at) VALUES (?, 'marketing_credit', ?, ?, ?, ?, ?, ?)`,
              [batch, r.staff_id, c.tracking, c.take, reason, admin.user_id, now]
            );
            await waive.markPaid(connection, c.tracking, c.take);
          }
        }
      }
      if (r.shop_list.length) {
        const batch = `W${runTag}${String(r.staff_id).padStart(3, "0")}S`;
        batches.push(batch);
        for (const b of r.shop_list) {
          await connection.query(
            `INSERT INTO app_waive_offs (batch_id, kind, staff_id, shop_id, invoice_id, amount, reason, created_by, created_at)
             VALUES (?, 'shop_dues', ?, ?, ?, ?, ?, ?, ?)`,
            [batch, b.staff_id, b.shop_id, b.app_invoice_id, b.owed, reason, admin.user_id, now]
          );
          // A bill already booked in the office system shows the cleared part as paid there too.
          if (b.status === "settled" && b.tracking) await waive.markPaid(connection, b.tracking, b.owed);
        }
      }
      if (r.held.length) {
        const sum = (k) => money(r.held.reduce((t, x) => t + x[k], 0));
        const ins = await connection.query(
          `INSERT INTO app_dues_handovers (staff_id, up_to_payment_id, expected_cash, expected_upi, expected_card, received_cash, received_upi, received_card,
                                           difference, payment_count, reason, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          [r.staff_id, Math.max(...r.held.map((x) => x.payment_id)), sum("cash"), sum("upi"), sum("card"), sum("cash"), sum("upi"), sum("card"), r.held.length, reason, admin.user_id, now]
        );
        handovers.push(ins[0].insertId);
      }
    }
    const summary = p.rows.map((r) => ({ staff_id: r.staff_id, name: r.name, cash_short: r.cash_short, stock_charged: r.stock_charged, marketing_credit: r.marketing_credit, held_total: r.held_total, shop_total: r.shop_total, cancel_total: r.cancel_total, not_cleared: r.not_cleared }));
    const [run] = await connection.query(
      `INSERT INTO app_credit_clearances (cutoff_date, note, staff_count, waived_total, held_total, shop_total, shop_snapshot, waive_batches, handover_ids, summary, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cutoff, note, p.rows.length, p.totals.waive_total, p.totals.held_total, p.totals.shop_total, includeShops ? JSON.stringify(p.shops) : null, JSON.stringify(batches), JSON.stringify(handovers), JSON.stringify(summary), admin.user_id, now]
    );
    await connection.commit();
    await logUserActivity({
      req, user_id: admin.user_id,
      action: `CREDIT CLEARED up to ${dmy(cutoff)}: Rs.${p.totals.waive_total} waived and Rs.${p.totals.held_total} held cash received, ${p.rows.length} salespeople (${note})`.slice(0, 245),
      reference_type: "app_credit_clearance", reference_id: run.insertId,
    });
    res.json({ message: `Credit up to ${dmy(cutoff)} cleared for ${p.rows.length} salespeople: Rs. ${p.totals.waive_total} waived off${cancelExtra ? `, Rs. ${p.totals.cancel_total} paid extra cancelled` : ""} and Rs. ${p.totals.held_total} of held cash marked received${includeShops ? `, and Rs. ${p.totals.shop_total} of shop credit (${p.totals.shop_bills} bills) cleared` : ""}.`, run_id: run.insertId });
  } catch (error) {
    try { await connection.rollback(); } catch (e) { /* nothing to undo */ }
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("clear credit apply error:", error);
    res.status(500).json({ message: `Could not clear the credit: ${error.message}` });
  } finally {
    connection.release();
  }
};

exports.list = async (req, res) => {
  try {
    await requireAdmin(pool, req.body.userId);
    await ensureTable();
    const [rows] = await pool.query(
      `SELECT c.run_id, DATE_FORMAT(c.cutoff_date, '%Y-%m-%d') AS cutoff_date, c.note, c.staff_count, c.waived_total, c.held_total, c.shop_total, (c.shop_snapshot IS NOT NULL) AS has_shop_report, c.summary,
              DATE_FORMAT(c.created_at, '%Y-%m-%d %H:%i') AS created_at, a.name AS created_by, c.reversed,
              DATE_FORMAT(c.reversed_at, '%Y-%m-%d %H:%i') AS reversed_at, r.name AS reversed_by, c.reverse_reason
       FROM app_credit_clearances c LEFT JOIN users a ON a.user_id = c.created_by LEFT JOIN users r ON r.user_id = c.reversed_by
       ORDER BY c.run_id DESC LIMIT 50`
    );
    res.json({ runs: rows.map((r) => { let s = []; try { s = JSON.parse(r.summary || "[]"); } catch (e) { s = []; } return { ...r, summary: s }; }) });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("clear credit list error:", error);
    res.status(500).json({ message: `Could not load the earlier clearances: ${error.message}` });
  }
};

// Puts everything of one run back: the waive-offs are reversed and the held cash is owed by the salespeople again.
exports.revoke = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const admin = await requireAdmin(pool, req.body.userId);
    await ensureTable();
    const reason = String(req.body.reason || "").trim().slice(0, 300);
    if (reason.length < 3) throw fail(400, "Write why this is being revoked");
    await connection.beginTransaction();
    const [[run]] = await connection.query("SELECT * FROM app_credit_clearances WHERE run_id = ? FOR UPDATE", [Number(req.body.run_id)]);
    if (!run) throw fail(404, "That clearance was not found");
    if (Number(run.reversed) === 1) throw fail(400, "This clearance was already revoked");
    const batches = JSON.parse(run.waive_batches || "[]");
    const handovers = JSON.parse(run.handover_ids || "[]");
    let back = 0;
    for (const b of batches) {
      const done = await waive.reverseBatch(connection, b, admin.user_id, `Clearance ${run.run_id} revoked: ${reason}`.slice(0, 300));
      if (done) back = money(back + done.total);
    }
    if (handovers.length) {
      await connection.query("UPDATE app_dues_handovers SET undone = 1, undone_by = ?, undone_at = ? WHERE handover_id IN (?) AND undone = 0", [admin.user_id, getISTTimestamp(), handovers]);
    }
    await connection.query(
      "UPDATE app_credit_clearances SET reversed = 1, reversed_by = ?, reversed_at = ?, reverse_reason = ? WHERE run_id = ?",
      [admin.user_id, getISTTimestamp(), reason, run.run_id]
    );
    await connection.commit();
    await logUserActivity({
      req, user_id: admin.user_id, action: `CREDIT CLEARANCE ${run.run_id} REVOKED: Rs.${back} owed again, held cash back with the salespeople (${reason})`.slice(0, 245),
      reference_type: "app_credit_clearance", reference_id: run.run_id,
    });
    res.json({ message: `Clearance revoked. Rs. ${back} is owed again and the held cash is back with the salespeople.` });
  } catch (error) {
    try { await connection.rollback(); } catch (e) { /* nothing to undo */ }
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("clear credit revoke error:", error);
    res.status(500).json({ message: `Could not revoke the clearance: ${error.message}` });
  } finally {
    connection.release();
  }
};

// The shops' unpaid bills up to the cut-off, as a list to collect by hand. With run_id it is the list saved when that clearance was made
// (the shops' credit is cleared then, so it can no longer be read live); with cutoff it is what is unpaid right now.
exports.shopReport = async (req, res) => {
  try {
    await requireAdmin(pool, req.body.userId);
    await ensureTable();
    let bills, cutoff, savedAt = null;
    if (req.body.run_id) {
      const [[run]] = await pool.query("SELECT DATE_FORMAT(cutoff_date, '%Y-%m-%d') AS cutoff, shop_snapshot, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS at FROM app_credit_clearances WHERE run_id = ?", [Number(req.body.run_id)]);
      if (!run) throw fail(404, "That clearance was not found");
      if (!run.shop_snapshot) throw fail(404, "That clearance did not include shop credit");
      bills = JSON.parse(run.shop_snapshot); cutoff = run.cutoff; savedAt = run.at;
    } else {
      cutoff = req.body.cutoff;
      if (!isDate(cutoff)) throw fail(400, "Choose the last day");
      bills = await shopBills(pool, cutoff);
    }
    const total = money(bills.reduce((t, b) => t + b.owed, 0));
    res.json({ cutoff, saved_at: savedAt, generated_at: getISTTimestamp(), bills, totals: { bills: bills.length, shops: new Set(bills.map((b) => b.shop_id)).size, owed: total } });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("clear credit shop report error:", error);
    res.status(500).json({ message: `Could not prepare the shop credit list: ${error.message}` });
  }
};
