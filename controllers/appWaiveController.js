const pool = require("../config/db");
const { openCreditInvoices, OUTSTANDING_SQL, COLLECTED_JOIN } = require("../utils/appDues");
const { ensureWaiveTable, waivedShortByDay, officeCreditOfDay, creditStaffIds } = require("../utils/appWaive");
const { logUserActivity } = require("../utils/logUserActivity");
const { getISTTimestamp } = require("../utils/dateUtils");
const { ensureTable: ensureDuesHandovers, heldPayments } = require("../utils/appDuesHeld");

// Money a salesperson took from shops and has not given to the office yet. The shop's credit drops when the shop pays
// the salesperson, but what he owes the office does not: it moves here and stays until the office receives it.
const heldCash = async (db, staffId = null, onDay = null) => {
  await ensureDuesHandovers();
  const rows = (await heldPayments(db, staffId, { settledDaysOnly: true })).filter((p) => !onDay || onDay(p.paid_date));
  const byStaff = new Map();
  for (const p of rows) byStaff.set(p.staff_id, money((byStaff.get(p.staff_id) || 0) + p.total));
  return { total: money(rows.reduce((t, p) => t + p.total, 0)), byStaff, payments: rows };
};
exports.heldCash = heldCash;

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const text = (v, max) => (v === undefined || v === null ? null : String(v).trim().slice(0, max) || null);
const fail = (status, message) => Object.assign(new Error(message), { status });
const batchId = () => `W${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`.toUpperCase();

const KIND_LABEL = { shop_dues: "Shop credit", cash_short: "Cash short at settlement", stock_charged: "Stock charged", marketing_credit: "Marketing bill credit", pending: "Short and bill credit" };

// ---------------------------------------------------------------- what a salesperson owes

// Credit left with shops on the bills this salesperson made, shop by shop.
const shopCredit = async (db, staffId, onDay = null) => {
  // Only bills of settled days: what a shop owes on today's bills counts once the day is settled.
  const found = await openCreditInvoices(db, { ...(staffId ? { staffId } : {}), settledOnly: true });
  const open = onDay ? found.filter((r) => onDay(r.ymd)) : found;
  const byShop = new Map();
  for (const r of open) {
    const e = byShop.get(r.shop_id) || { shop_id: r.shop_id, owed: 0, invoices: 0, oldest: r.ymd, staff_id: r.staff_id };
    e.owed = money(e.owed + Number(r.owed));
    e.invoices += 1;
    if (r.ymd < e.oldest) e.oldest = r.ymd;
    byShop.set(r.shop_id, e);
  }
  const ids = [...byShop.keys()];
  const info = {};
  if (ids.length) {
    const [shops] = await db.query(
      `SELECT s.shop_id, s.shop_name, r.route_name FROM app_shops s LEFT JOIN app_routes r ON r.route_id = s.route_id WHERE s.shop_id IN (?)`,
      [ids]
    );
    for (const s of shops) info[s.shop_id] = s;
  }
  const shops = [...byShop.values()]
    .map((e) => ({ ...e, shop_name: (info[e.shop_id] || {}).shop_name || `Shop ${e.shop_id}`, route_name: (info[e.shop_id] || {}).route_name || null }))
    .sort((a, b) => b.owed - a.owed);
  return { total: money(shops.reduce((t, s) => t + s.owed, 0)), shops, open };
};

// Unpaid part of a marketing salesperson's settlement bills (sale less expenses, minus what was paid).
const marketingCredit = async (db, staffId) => {
  const payable = "(fs.TotalAmount - (COALESCE(fs.FuelExpenses, 0) + COALESCE(fs.VehcileServiceExpenses, 0) + COALESCE(fs.OtherExpenses, 0)))";
  const params = [];
  let who = "";
  if (staffId) { who = "AND fs.UserId = ?"; params.push(staffId); }
  const [rows] = await db.query(
    `SELECT fs.sale_tracking_Id AS tracking, fs.invoiceNumber, fs.UserId AS staff_id, DATE_FORMAT(fs.DateofTransaction, '%Y-%m-%d') AS date,
            ${payable} AS payable, fs.AmountPaid
     FROM final_sale fs
     JOIN (SELECT sale_tracking_Id, MIN(sale_type) AS sale_type FROM sales GROUP BY sale_tracking_Id) s
       ON fs.sale_tracking_Id = s.sale_tracking_Id AND s.sale_type = 'marketing'
     WHERE fs.isActive = 1 ${who} AND ${payable} - fs.AmountPaid > 0.004`,
    params
  );
  if (!rows.length) return [];
  const [w] = await db.query(
    "SELECT tracking, SUM(amount) AS amt FROM app_waive_offs WHERE kind = 'marketing_credit' AND reversed = 0 AND tracking IN (?) GROUP BY tracking",
    [rows.map((r) => r.tracking)]
  );
  const waived = {};
  for (const r of w) waived[r.tracking] = money(r.amt);
  return rows.map((r) => ({
    kind: "marketing_credit", settlement_id: null, staff_id: r.staff_id, date: r.date, amount: money(r.payable), tracking: r.tracking,
    invoice_no: r.invoiceNumber, waived: waived[r.tracking] || 0, owed: money(Number(r.payable) - Number(r.AmountPaid)), label: KIND_LABEL.marketing_credit,
  }));
};

// What day settlements left unpaid by the salesperson: cash not handed over, and stock charged to him.
// Read from the saved settlement (undone days do not count), less what the office waived or was paid since.
const shortages = async (db, staffId) => {
  await ensureWaiveTable();
  const params = [];
  let where = `details IS NOT NULL AND (details LIKE '%"difference":-%' OR details NOT LIKE '%"extra_charge":0,%')`;
  if (staffId) { where = `staff_id = ? AND ${where}`; params.push(staffId); }
  const [rows] = await db.query(
    `SELECT settlement_id, staff_id, DATE_FORMAT(settle_date, '%Y-%m-%d') AS settle_date, details FROM app_day_settlements WHERE ${where} ORDER BY settlement_id`,
    params
  );
  const found = [];
  for (const row of rows) {
    let det = null;
    try { det = typeof row.details === "string" ? JSON.parse(row.details) : row.details; } catch (e) { det = null; }
    if (!det || det.undone || !det.handover) continue;
    const h = det.handover;
    const short = money(-Number(h.difference || 0));
    // Money the office already took from the salesperson against this shortage in View Credit (Pay Now).
    const paidLater = money((det.credit_payments || []).reduce((t, p) => t + Number(p.total || 0), 0));
    if (short > 0.004) found.push({ kind: "cash_short", settlement_id: row.settlement_id, staff_id: row.staff_id, date: row.settle_date, amount: short, paid_later: paidLater, tracking: null });
    const extra = money(h.extra_charge);
    const tracking = det.undo && det.undo.ds_tracking;
    if (extra > 0.004 && tracking) found.push({ kind: "stock_charged", settlement_id: row.settlement_id, staff_id: row.staff_id, date: row.settle_date, amount: extra, tracking });
  }
  const ids = [...new Set(found.map((f) => f.settlement_id))];
  const waived = {};
  if (ids.length) {
    const [w] = await db.query(
      "SELECT settlement_id, kind, SUM(amount) AS amt FROM app_waive_offs WHERE kind IN ('cash_short','stock_charged') AND reversed = 0 AND settlement_id IN (?) GROUP BY settlement_id, kind",
      [ids]
    );
    for (const r of w) waived[`${r.kind}:${r.settlement_id}`] = money(r.amt);
  }
  const trackings = found.filter((f) => f.tracking).map((f) => f.tracking);
  const sales = {};
  if (trackings.length) {
    const [fs] = await db.query("SELECT sale_tracking_Id, TotalAmount, AmountPaid, isActive FROM final_sale WHERE sale_tracking_Id IN (?)", [trackings]);
    for (const f of fs) sales[String(f.sale_tracking_Id)] = f;
  }
  const items = found.map((f) => {
    const waivedAmt = waived[`${f.kind}:${f.settlement_id}`] || 0;
    let owed;
    if (f.kind === "cash_short") owed = Math.max(0, money(f.amount - waivedAmt - f.paid_later));
    else {
      const sale = sales[String(f.tracking)];
      owed = sale && Number(sale.isActive) === 1 ? Math.max(0, money(Number(sale.TotalAmount) - Number(sale.AmountPaid))) : 0;
    }
    return { ...f, waived: waivedAmt, owed, label: KIND_LABEL[f.kind] };
  });
  // A day's stock charge is also a marketing bill (DS-): listed once, as "stock charged".
  const charged = new Set(trackings.map(String));
  return [...items, ...(await marketingCredit(db, staffId)).filter((m) => !charged.has(String(m.tracking)))];
};

// Money paid over what was due: an app day handed over or paid more than it needed to, or a marketing bill paid above
// its amount. View Credit adds these (negative) lines into the salesperson's total, so they have to come off what can
// be waived off, or the total goes below zero. { staff_id: amount }
const extraPaidItems = async (db, staffId) => {
  const items = [];
  // Only days with money handed over in excess, or paid later in View Credit, can end up negative.
  const where = `details IS NOT NULL AND invoice_count > 0 AND (details LIKE '%"credit_payments"%'
    OR (details NOT LIKE '%"difference":-%' AND details NOT LIKE '%"difference":0,%' AND details NOT LIKE '%"difference":0}%'))`;
  const [rows] = await db.query(
    `SELECT settlement_id, staff_id, DATE_FORMAT(settle_date, '%Y-%m-%d') AS settle_date, details FROM app_day_settlements WHERE ${staffId ? "staff_id = ? AND " : ""}${where}`,
    staffId ? [staffId] : []
  );
  const waived = await waivedShortByDay(db);
  for (const row of rows) {
    let det = null;
    try { det = typeof row.details === "string" ? JSON.parse(row.details) : row.details; } catch (e) { det = null; }
    if (!det || det.undone || !det.handover || !det.handover.received) continue;
    const owed = officeCreditOfDay(det, waived[row.settlement_id] || 0);
    if (owed < -0.004) items.push({ staff_id: row.staff_id, kind: "day", settlement_id: row.settlement_id, date: row.settle_date, amount: money(-owed), invoice_no: det.invoice_no || null });
  }
  const credit = "((fs.TotalAmount - (COALESCE(fs.FuelExpenses, 0) + COALESCE(fs.VehcileServiceExpenses, 0) + COALESCE(fs.OtherExpenses, 0))) - fs.AmountPaid)";
  const [bills] = await db.query(
    `SELECT fs.UserId AS staff_id, fs.invoiceNumber, fs.sale_tracking_Id AS tracking, DATE_FORMAT(fs.DateofTransaction, '%Y-%m-%d') AS date, -${credit} AS amt FROM final_sale fs
     JOIN (SELECT sale_tracking_Id, MIN(sale_type) AS sale_type FROM sales GROUP BY sale_tracking_Id) s
       ON fs.sale_tracking_Id = s.sale_tracking_Id AND s.sale_type = 'marketing'
     WHERE fs.isActive = 1 ${staffId ? "AND fs.UserId = ?" : ""} AND ${credit} < -0.004`,
    staffId ? [staffId] : []
  );
  for (const b of bills) items.push({ staff_id: b.staff_id, kind: "bill", settlement_id: null, tracking: b.tracking, date: b.date, amount: money(b.amt), invoice_no: b.invoiceNumber || null });
  return items;
};

const extraPaid = async (db, staffId) => {
  const extra = {};
  for (const i of await extraPaidItems(db, staffId)) extra[i.staff_id] = money((extra[i.staff_id] || 0) + i.amount);
  return extra;
};

// The short and bill part of a salesperson's credit: the unpaid lines, less what was paid extra elsewhere. This is
// what "waive off from total credit" can cancel; money still with shops is waived shop by shop.
const officeDue = async (db, staffId) => {
  const [all, extra] = await Promise.all([shortages(db, staffId), extraPaid(db, staffId)]);
  const items = all.filter((x) => x.owed > 0.004);
  const gross = money(items.reduce((t, x) => t + x.owed, 0));
  const excess = extra[staffId] || 0;
  return { items, gross, excess, net: Math.max(0, money(gross - excess)) };
};

const nothingLeft = (due) => fail(400, due.excess > 0
  ? `Nothing can be waived off: the Rs. ${due.excess.toFixed(2)} paid extra on other days already covers what is unpaid`
  : "Nothing is left to waive off here");

const staffNames = async (db, ids) => {
  if (!ids.length) return {};
  const [rows] = await db.query("SELECT user_id, name FROM users WHERE user_id IN (?)", [ids]);
  const m = {};
  for (const r of rows) m[r.user_id] = r.name;
  return m;
};

// One line per admin action: the rows that share a batch are one waive-off.
const historyRows = async (db, { staffId = null, kind = null, from = null, to = null, limit = 300 } = {}) => {
  await ensureWaiveTable();
  const where = ["1 = 1"];
  const params = [];
  if (staffId) { where.push("w.staff_id = ?"); params.push(staffId); }
  if (kind) { where.push("w.kind = ?"); params.push(kind); }
  if (from) { where.push("w.created_at >= ?"); params.push(`${from} 00:00:00`); }
  if (to) { where.push("w.created_at <= ?"); params.push(`${to} 23:59:59`); }
  const [rows] = await db.query(
    `SELECT w.*, DATE_FORMAT(w.created_at, '%Y-%m-%d %H:%i:%s') AS created_text, DATE_FORMAT(w.reversed_at, '%Y-%m-%d %H:%i:%s') AS reversed_text,
            u.name AS staff_name, a.name AS admin_name, ra.name AS reversed_name, sh.shop_name, i.invoice_no,
            DATE_FORMAT(i.invoice_date, '%Y-%m-%d') AS invoice_date, DATE_FORMAT(s.settle_date, '%Y-%m-%d') AS settle_date,
            f.invoiceNumber AS marketing_invoice, DATE_FORMAT(f.DateofTransaction, '%Y-%m-%d') AS marketing_date
     FROM app_waive_offs w
     LEFT JOIN users u ON u.user_id = w.staff_id
     LEFT JOIN users a ON a.user_id = w.created_by
     LEFT JOIN users ra ON ra.user_id = w.reversed_by
     LEFT JOIN app_shops sh ON sh.shop_id = w.shop_id
     LEFT JOIN app_invoices i ON i.app_invoice_id = w.invoice_id
     LEFT JOIN app_day_settlements s ON s.settlement_id = w.settlement_id
     LEFT JOIN final_sale f ON w.tracking IS NOT NULL AND f.sale_tracking_Id = w.tracking COLLATE utf8mb4_general_ci
     WHERE ${where.join(" AND ")} ORDER BY w.waive_id DESC LIMIT 2000`,
    params
  );
  const batches = new Map();
  for (const r of rows) {
    let b = batches.get(r.batch_id);
    if (!b) {
      b = {
        batch_id: r.batch_id, kind: r.kind, label: KIND_LABEL[r.kind] || r.kind, staff_id: r.staff_id, staff_name: r.staff_name,
        shop_name: r.shop_name || null, reason: r.reason, created_by: r.admin_name || "Admin", created_at: r.created_text,
        amount: 0, reversed: true, reversed_at: r.reversed_text, reversed_by: r.reversed_name || null, reverse_reason: r.reverse_reason, lines: [],
      };
      batches.set(r.batch_id, b);
    }
    b.amount = money(b.amount + Number(r.amount));
    if (r.kind !== b.kind && b.kind !== "pending") { b.kind = "pending"; b.label = KIND_LABEL.pending; }
    if (!r.reversed) b.reversed = false;
    b.lines.push({
      invoice_no: r.invoice_no || r.marketing_invoice || null, invoice_date: r.invoice_date || r.marketing_date || null, settlement_id: r.settlement_id || null,
      settle_date: r.settle_date || null, amount: money(r.amount),
    });
  }
  return [...batches.values()].slice(0, limit);
};

// ---------------------------------------------------------------- the phone

exports.myCredits = async (req, res) => {
  try {
    const staffId = req.staff.user_id;
    // Optional period (YYYY-MM-DD): lines are kept by their day (settlement day, bill date, waive-off day).
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    const from = ymd.test(String(req.query.from || "")) ? String(req.query.from) : null;
    const to = ymd.test(String(req.query.to || "")) ? String(req.query.to) : null;
    const inRange = (day) => {
      const d = String(day || "").slice(0, 10);
      return (!from || d >= from) && (!to || d <= to);
    };
    const [due, shop, history, extraAll, held] = await Promise.all([
      officeDue(pool, staffId), shopCredit(pool, staffId, from || to ? inRange : null), historyRows(pool, { staffId, limit: 60 }), extraPaidItems(pool, staffId),
      heldCash(pool, staffId, from || to ? inRange : null),
    ]);
    const items = due.items.filter((s) => inRange(s.date));
    const extraItems = extraAll.filter((e) => inRange(e.date)).sort((a, b) => (a.date < b.date ? 1 : -1));
    const gross = money(items.reduce((t, s) => t + s.owed, 0));
    const excess = money(extraItems.reduce((t, e) => t + e.amount, 0));
    // The salesperson's whole credit: short and bills (less paid extra), the money still with the shops they billed, and the
    // money taken from shops after the day's settlement that the office has not received yet. Same sum as the office's View Credit.
    const balance = money(gross - excess + shop.total + held.total);
    const waivedHistory = history.filter((h) => !h.reversed && inRange(h.created_at)).map((h) => ({
      batch_id: h.batch_id, label: h.label, shop_name: h.shop_name, amount: h.amount, reason: h.reason, created_at: h.created_at, created_by: h.created_by,
    }));
    res.json({
      period: { from, to },
      total: Math.max(0, balance),
      balance, // below zero: paid more than was due
      short: {
        total: Math.max(0, money(gross - excess)), gross, excess,
        items: items.map((s) => ({ kind: s.kind, label: s.label, settlement_id: s.settlement_id, invoice_no: s.invoice_no || null, date: s.date, amount: s.amount, waived: s.waived, owed: s.owed })),
        extra_items: extraItems.map((e) => ({ kind: e.kind, settlement_id: e.settlement_id, invoice_no: e.invoice_no, date: e.date, amount: e.amount })),
      },
      shop: { total: shop.total, shops: shop.shops.map((s) => ({ shop_id: s.shop_id, shop_name: s.shop_name, route_name: s.route_name, owed: s.owed, bills: s.invoices, oldest: s.oldest })) },
      in_hand: { total: held.total, items: held.payments.map((p) => ({ shop_name: p.shop_name, date: p.paid_date, amount: p.total })) },
      waived: { total: money(waivedHistory.reduce((t, h) => t + h.amount, 0)), items: waivedHistory },
    });
  } catch (error) {
    console.error("myCredits error:", error);
    res.status(500).json({ message: "Could not load your credits" });
  }
};

// ---------------------------------------------------------------- the office

// Every salesperson with credit records: owing, cleared (zero) or paid extra (below zero).
exports.overview = async (req, res) => {
  try {
    const [shop, short, extra, held] = await Promise.all([shopCredit(pool, null), shortages(pool, null), extraPaid(pool, null), heldCash(pool, null)]);
    const rows = new Map();
    const row = (id) => {
      if (!rows.has(id)) rows.set(id, { staff_id: id, shop_credit: 0, held: 0, cash_short: 0, stock_charged: 0, marketing_credit: 0 });
      return rows.get(id);
    };
    for (const r of shop.open) row(r.staff_id).shop_credit = money(row(r.staff_id).shop_credit + Number(r.owed));
    for (const [id, amt] of held.byStaff) row(id).held = amt;
    for (const s of short) if (s.owed > 0.004) row(s.staff_id)[s.kind] = money(row(s.staff_id)[s.kind] + s.owed);
    for (const id of await creditStaffIds(pool)) row(id);
    const names = await staffNames(pool, [...rows.keys()]);
    const staff = [...rows.values()]
      .map((r) => {
        const excess = extra[r.staff_id] || 0;
        const pending = money(r.cash_short + r.stock_charged + r.marketing_credit - excess); // below zero: paid extra
        return { ...r, name: names[r.staff_id] || `Staff ${r.staff_id}`, excess, pending, total: money(r.shop_credit + r.held + pending) };
      })
      .sort((a, b) => b.total - a.total || b.pending - a.pending);
    const [[{ n }]] = await pool.query("SELECT COUNT(DISTINCT batch_id) AS n FROM app_waive_offs WHERE reversed = 0");
    res.json({
      staff,
      totals: {
        shop_credit: money(staff.reduce((t, r) => t + r.shop_credit, 0)), held: money(staff.reduce((t, r) => t + r.held, 0)), cash_short: money(staff.reduce((t, r) => t + r.cash_short, 0)),
        stock_charged: money(staff.reduce((t, r) => t + r.stock_charged, 0)), marketing_credit: money(staff.reduce((t, r) => t + r.marketing_credit, 0)), pending: money(staff.reduce((t, r) => t + Math.max(0, r.pending), 0)), total: money(staff.reduce((t, r) => t + Math.max(0, r.total), 0)),
      },
      waive_offs: Number(n),
    });
  } catch (error) {
    console.error("waive overview error:", error);
    res.status(500).json({ message: "Could not load the credits" });
  }
};

exports.staffCredits = async (req, res) => {
  try {
    const staffId = Number(req.body.staff_id);
    if (!staffId) return res.status(400).json({ message: "Choose a salesperson" });
    const [shop, due, history, names, held] = await Promise.all([
      shopCredit(pool, staffId), officeDue(pool, staffId), historyRows(pool, { staffId, limit: 100 }), staffNames(pool, [staffId]), heldCash(pool, staffId),
    ]);
    res.json({
      staff: { staff_id: staffId, name: names[staffId] || `Staff ${staffId}` },
      total: money(due.gross - due.excess + shop.total + held.total), // the whole credit; below zero: paid extra
      held: { total: held.total, payments: held.payments },
      shop_credit: { total: shop.total, shops: shop.shops.map(({ staff_id, ...s }) => s) },
      short: { total: due.net, balance: money(due.gross - due.excess), gross: due.gross, excess: due.excess, items: due.items },
      history,
    });
  } catch (error) {
    console.error("waive staffCredits error:", error);
    res.status(500).json({ message: "Could not load this salesperson's credits" });
  }
};


// A printable statement of one salesperson from a day: the day settlements, the credit bills, the money taken from shops
// (and where it is now), the waive-offs, and what is owed today. Read only.
exports.statement = async (req, res) => {
  try {
    const staffId = Number(req.body.staff_id);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.from || "")) ? String(req.body.from) : null;
    if (!staffId || !from) return res.status(400).json({ message: "Choose a salesperson and a start date" });
    const [shop, due, held, names] = await Promise.all([shopCredit(pool, staffId), officeDue(pool, staffId), heldCash(pool, staffId), staffNames(pool, [staffId])]);
    const [days] = await pool.query(
      `SELECT settlement_id, DATE_FORMAT(settle_date, '%Y-%m-%d') AS date, DATE_FORMAT(settled_at, '%H:%i') AS settled_time, invoice_count, total_amount, cash_amount, upi_amount, card_amount, credit_amount, details
       FROM app_day_settlements WHERE staff_id = ? AND settle_date >= ? AND invoice_count > 0 ORDER BY settle_date, settlement_id`, [staffId, from]
    );
    const dayRows = [];
    for (const d of days) {
      let det = null;
      try { det = typeof d.details === "string" ? JSON.parse(d.details) : d.details; } catch (e) { det = null; }
      if (!det || det.undone) continue;
      const h = det.handover || {};
      dayRows.push({
        date: d.date, settled_time: d.settled_time, bills: d.invoice_count, sale: money(d.total_amount), cash: money(d.cash_amount), upi: money(d.upi_amount), card: money(d.card_amount), credit: money(d.credit_amount),
        net_payable: money(h.net_payable), received: money((h.received || {}).total), difference: money(h.difference), extra_charge: money(h.extra_charge),
        paid_later: money((det.credit_payments || []).reduce((t, p) => t + Number(p.total || 0), 0)),
      });
    }
    const [bills] = await pool.query(
      `SELECT i.invoice_no, DATE_FORMAT(i.invoice_date, '%Y-%m-%d') AS date, i.status, s.shop_name, i.total_amount, i.credit_amount,
              COALESCE(c.collected, 0) AS collected, ${OUTSTANDING_SQL} AS owed
       FROM app_invoices i ${COLLECTED_JOIN} LEFT JOIN app_shops s ON s.shop_id = i.shop_id
       WHERE i.staff_id = ? AND i.invoice_date >= ? AND i.status <> 'rejected' AND i.credit_amount > 0
       ORDER BY i.invoice_date, i.app_invoice_id`, [staffId, from]
    );
    const [pays] = await pool.query(
      `SELECT p.payment_id, DATE_FORMAT(p.created_at, '%Y-%m-%d') AS date, DATE_FORMAT(p.created_at, '%H:%i') AS time, s.shop_name, p.cash_amount, p.upi_amount, p.card_amount, p.total_amount
       FROM app_payments p LEFT JOIN app_shops s ON s.shop_id = p.shop_id WHERE p.staff_id = ? AND p.created_at >= ? ORDER BY p.created_at, p.payment_id`, [staffId, `${from} 00:00:00`]
    );
    const heldIds = new Set((await heldPayments(pool, staffId)).map((r) => r.payment_id));
    const heldShown = new Set((await heldPayments(pool, staffId, { settledDaysOnly: true })).map((r) => r.payment_id));
    const dayOf = new Map(dayRows.map((d) => [d.date, d]));
    const payments = pays.map((p) => {
      let where;
      if (heldShown.has(p.payment_id)) where = "With the salesperson, not yet given to the office";
      else if (heldIds.has(p.payment_id)) where = "Today's bills not settled yet; counted when the day is settled";
      else if (dayOf.has(p.date)) where = "Given to the office with the day's settlement";
      else where = "Received by the office";
      return { date: p.date, time: p.time, shop_name: p.shop_name, cash: money(p.cash_amount), upi: money(p.upi_amount), card: money(p.card_amount), total: money(p.total_amount), where };
    });
    const [waives] = await pool.query(
      `SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS at, kind, amount, reason, reversed FROM app_waive_offs WHERE staff_id = ? AND created_at >= ? ORDER BY created_at`, [staffId, `${from} 00:00:00`]
    );
    res.json({
      staff: { staff_id: staffId, name: names[staffId] || `Staff ${staffId}` }, from, generated_at: getISTTimestamp(),
      summary: { shop_credit: shop.total, held: held.total, short: money(due.gross - due.excess), total: money(due.gross - due.excess + shop.total + held.total) },
      days: dayRows, bills: bills.map((b) => ({ ...b, total_amount: money(b.total_amount), credit_amount: money(b.credit_amount), collected: money(b.collected), owed: money(b.owed) })),
      payments, waives: waives.map((w) => ({ ...w, amount: money(w.amount), label: KIND_LABEL[w.kind] || w.kind, reversed: Number(w.reversed) === 1 })),
    });
  } catch (error) {
    console.error("waive statement error:", error);
    res.status(500).json({ message: `Could not prepare the statement: ${error.message}` });
  }
};

exports.history = async (req, res) => {
  try {
    const { staff_id, kind, from, to } = req.body || {};
    const batches = await historyRows(pool, { staffId: Number(staff_id) || null, kind: kind || null, from: from || null, to: to || null });
    res.json({ history: batches, total: money(batches.filter((b) => !b.reversed).reduce((t, b) => t + b.amount, 0)) });
  } catch (error) {
    console.error("waive history error:", error);
    res.status(500).json({ message: "Could not load the waive-off history" });
  }
};

// final_sale of a booked bill (or of a day's charged stock): the waived part counts as paid, with no payment history,
// so the cash and UPI reports stay true. isSettled is set first: MySQL reads the assignments left to right.
const markPaid = (conn, tracking, amount) =>
  conn.query(
    `UPDATE final_sale SET isSettled = IF(AmountPaid + ? >= TotalAmount - 0.005, 1, isSettled), AmountPaid = AmountPaid + ?
     WHERE sale_tracking_Id = ? AND isActive = 1`,
    [amount, amount, tracking]
  );
const markUnpaid = (conn, tracking, amount) =>
  conn.query(
    `UPDATE final_sale SET isSettled = IF(AmountPaid - ? >= TotalAmount - 0.005, isSettled, 0), AmountPaid = GREATEST(0, AmountPaid - ?)
     WHERE sale_tracking_Id = ? AND isActive = 1`,
    [amount, amount, tracking]
  );

exports.waive = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureWaiveTable();
    const kind = String(req.body.kind || "");
    const adminId = req.body.userId || null;
    const reason = text(req.body.reason, 300);
    if (!KIND_LABEL[kind]) throw fail(400, "Choose what to waive off");
    if (!reason || reason.length < 3) throw fail(400, "Write the reason for the waive-off");
    const wantAll = req.body.full === true;
    const asked = money(req.body.amount);
    if (!wantAll && !(asked > 0)) throw fail(400, "Enter the amount to waive off");

    await connection.beginTransaction();
    const now = getISTTimestamp();
    const batch = batchId();
    let total = 0;
    let staffId = null;
    let summary = "";

    if (kind === "shop_dues") {
      const shopId = Number(req.body.shop_id);
      if (!shopId) throw fail(400, "Choose a shop");
      const onlyStaff = Number(req.body.staff_id) || null;
      await connection.query("SELECT app_invoice_id FROM app_invoices WHERE shop_id = ? FOR UPDATE", [shopId]);
      const open = (await openCreditInvoices(connection, { shopIds: [shopId], staffId: onlyStaff }))
        .sort((a, b) => (a.ymd < b.ymd ? -1 : a.ymd > b.ymd ? 1 : a.app_invoice_id - b.app_invoice_id));
      const owed = money(open.reduce((t, o) => t + Number(o.owed), 0));
      if (owed <= 0.004) throw fail(400, "This shop has no credit left to waive off");
      const amount = wantAll ? owed : asked;
      if (amount > owed + 0.005) throw fail(400, `Only Rs. ${owed.toFixed(2)} is left to waive off here`);
      let left = amount;
      for (const inv of open) {
        if (left <= 0.004) break;
        const take = money(Math.min(Number(inv.owed), left));
        if (take <= 0) continue;
        left = money(left - take);
        await connection.query(
          `INSERT INTO app_waive_offs (batch_id, kind, staff_id, shop_id, invoice_id, amount, reason, created_by, created_at)
           VALUES (?, 'shop_dues', ?, ?, ?, ?, ?, ?, ?)`,
          [batch, inv.staff_id, shopId, inv.app_invoice_id, take, reason, adminId, now]
        );
        // A bill already booked in the office system shows the waived part as paid there too.
        if (inv.status === "settled" && inv.final_sale_tracking_id) await markPaid(connection, inv.final_sale_tracking_id, take);
        staffId = staffId || inv.staff_id;
      }
      total = amount;
      const [[sh]] = await connection.query("SELECT shop_name FROM app_shops WHERE shop_id = ?", [shopId]);
      summary = `Rs. ${amount} of shop credit at ${sh ? sh.shop_name : shopId}`;
    } else if (kind === "marketing_credit") {
      const tracking = String(req.body.tracking || "");
      if (!tracking) throw fail(400, "Choose the bill");
      const [[fs]] = await connection.query(
        `SELECT UserId, invoiceNumber, (TotalAmount - (COALESCE(FuelExpenses, 0) + COALESCE(VehcileServiceExpenses, 0) + COALESCE(OtherExpenses, 0))) - AmountPaid AS owed
         FROM final_sale WHERE sale_tracking_Id = ? AND isActive = 1 FOR UPDATE`,
        [tracking]
      );
      if (!fs) throw fail(404, "Bill not found");
      if (money(fs.owed) <= 0.004) throw fail(400, "Nothing is left to waive off here");
      const due = await officeDue(connection, fs.UserId);
      const owed = Math.min(money(fs.owed), due.net);
      if (owed <= 0.004) throw nothingLeft(due);
      const amount = wantAll ? owed : asked;
      if (amount > owed + 0.005) throw fail(400, `Only Rs. ${owed.toFixed(2)} is left to waive off here`);
      await connection.query(
        `INSERT INTO app_waive_offs (batch_id, kind, staff_id, tracking, amount, reason, created_by, created_at)
         VALUES (?, 'marketing_credit', ?, ?, ?, ?, ?, ?)`,
        [batch, fs.UserId, tracking, amount, reason, adminId, now]
      );
      await markPaid(connection, tracking, amount);
      staffId = fs.UserId;
      total = amount;
      summary = `Rs. ${amount} of marketing bill ${fs.invoiceNumber}`;
    } else if (kind === "pending") {
      // Waive off part or all of a salesperson's short and bill credit: oldest day first, cash short before stock
      // charged. Money still with shops is waived shop by shop (that cancels the shop's debt), so it is not touched here.
      const sid = Number(req.body.staff_id);
      if (!sid) throw fail(400, "Choose a salesperson");
      await connection.query("SELECT settlement_id FROM app_day_settlements WHERE staff_id = ? FOR UPDATE", [sid]);
      const due = await officeDue(connection, sid);
      const items = due.items
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || (a.kind === "cash_short" ? -1 : 0));
      const owed = due.net;
      if (owed <= 0.004) throw nothingLeft(due);
      const amount = wantAll ? owed : asked;
      if (amount > owed + 0.005) throw fail(400, `Only Rs. ${owed.toFixed(2)} is pending`);
      let left = amount;
      for (const it of items) {
        if (left <= 0.004) break;
        const take = money(Math.min(it.owed, left));
        left = money(left - take);
        await connection.query(
          `INSERT INTO app_waive_offs (batch_id, kind, staff_id, settlement_id, tracking, amount, reason, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [batch, it.kind, sid, it.settlement_id, it.tracking || null, take, reason, adminId, now]
        );
        if (it.kind === "stock_charged" || it.kind === "marketing_credit") await markPaid(connection, it.tracking, take);
      }
      staffId = sid;
      total = amount;
      summary = `Rs. ${amount} of the total credit pending to the office`;
    } else {
      const settlementId = Number(req.body.settlement_id);
      if (!settlementId) throw fail(400, "Choose the settlement");
      await connection.query("SELECT settlement_id FROM app_day_settlements WHERE settlement_id = ? FOR UPDATE", [settlementId]);
      const [[row]] = await connection.query("SELECT staff_id FROM app_day_settlements WHERE settlement_id = ?", [settlementId]);
      if (!row) throw fail(404, "Settlement not found");
      const due = await officeDue(connection, row.staff_id);
      const item = due.items.find((s) => s.settlement_id === settlementId && s.kind === kind);
      if (!item) throw fail(400, "Nothing is left to waive off here");
      const owed = Math.min(item.owed, due.net);
      if (owed <= 0.004) throw nothingLeft(due);
      const amount = wantAll ? owed : asked;
      if (amount > owed + 0.005) throw fail(400, `Only Rs. ${owed.toFixed(2)} is left to waive off here`);
      await connection.query(
        `INSERT INTO app_waive_offs (batch_id, kind, staff_id, settlement_id, tracking, amount, reason, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [batch, kind, row.staff_id, settlementId, kind === "stock_charged" ? item.tracking : null, amount, reason, adminId, now]
      );
      if (kind === "stock_charged") await markPaid(connection, item.tracking, amount);
      staffId = row.staff_id;
      total = amount;
      summary = `Rs. ${amount} ${kind === "cash_short" ? "cash short" : "stock charged"} of settlement ${settlementId}`;
    }

    await connection.commit();
    await logUserActivity({ req, user_id: adminId, action: `Waived off ${summary} (${reason})`, reference_type: "app_waive_off", reference_id: staffId });
    res.json({ message: `Rs. ${total} waived off`, batch_id: batch, amount: total });
  } catch (error) {
    try { await connection.rollback(); } catch (e) { /* nothing to undo */ }
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("waive error:", error);
    res.status(500).json({ message: "Could not waive it off" });
  } finally {
    connection.release();
  }
};

// Puts one waive-off batch back inside a running transaction: the credit is owed again. Returns the amount, or null when the
// batch is missing or already reversed. The rows stay, marked as reversed.
const reverseBatch = async (connection, batchId, adminId, reason) => {
  const [rows] = await connection.query("SELECT * FROM app_waive_offs WHERE batch_id = ? AND reversed = 0 FOR UPDATE", [String(batchId || "")]);
  if (!rows.length) return null;
  const now = getISTTimestamp();
  let total = 0;
  for (const r of rows) {
    total = money(total + Number(r.amount));
    await connection.query(
      "UPDATE app_waive_offs SET reversed = 1, reversed_by = ?, reversed_at = ?, reverse_reason = ? WHERE waive_id = ?",
      [adminId, now, reason, r.waive_id]
    );
    if (r.kind === "shop_dues") {
      const [[inv]] = await connection.query("SELECT status, final_sale_tracking_id FROM app_invoices WHERE app_invoice_id = ?", [r.invoice_id]);
      if (inv && inv.status === "settled" && inv.final_sale_tracking_id) await markUnpaid(connection, inv.final_sale_tracking_id, Number(r.amount));
    } else if (r.kind === "marketing_credit") {
      if (r.tracking) await markUnpaid(connection, r.tracking, Number(r.amount));
    } else if (r.kind === "stock_charged") {
      const [[s]] = await connection.query("SELECT details FROM app_day_settlements WHERE settlement_id = ?", [r.settlement_id]);
      let det = null;
      try { det = s && s.details ? (typeof s.details === "string" ? JSON.parse(s.details) : s.details) : null; } catch (e) { det = null; }
      const tracking = det && det.undo && det.undo.ds_tracking;
      if (tracking) await markUnpaid(connection, tracking, Number(r.amount));
    }
  }
  return { total, staffId: rows[0].staff_id };
};
exports.reverseBatch = reverseBatch;

exports.reverse = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureWaiveTable();
    const adminId = req.body.userId || null;
    const reason = text(req.body.reason, 300);
    if (!reason) throw fail(400, "Write why the waive-off is being reversed");
    await connection.beginTransaction();
    const done = await reverseBatch(connection, req.body.batch_id, adminId, reason);
    if (!done) throw fail(400, "This waive-off is already reversed or does not exist");
    await connection.commit();
    await logUserActivity({ req, user_id: adminId, action: `Reversed waive-off ${req.body.batch_id} of Rs. ${done.total} (${reason})`, reference_type: "app_waive_off", reference_id: done.staffId });
    res.json({ message: `Rs. ${done.total} is owed again` });
  } catch (error) {
    try { await connection.rollback(); } catch (e) { /* nothing to undo */ }
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("waive reverse error:", error);
    res.status(500).json({ message: "Could not reverse the waive-off" });
  } finally {
    connection.release();
  }
};

exports.officeDue = officeDue;
exports.allShortages = (db) => shortages(db, null);
exports.allExtraPaid = (db) => extraPaid(db, null);
exports.allExtraPaidItems = (db) => extraPaidItems(db, null);
exports.markPaid = markPaid;
exports.shortages = shortages;
exports.shopCredit = shopCredit;
