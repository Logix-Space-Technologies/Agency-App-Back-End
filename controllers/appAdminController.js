const crypto = require("crypto");
const { versionsFor } = require("../utils/appVersionSeen");
const pool = require("../config/db");
const { purgeOldAppLogs, RETENTION_DAYS } = require("../utils/appLog");
const { logUserActivity } = require("../utils/logUserActivity");
const { deletedByAdmin, statusExpr, belowPriceSql, abovePriceSql } = require("../utils/appInvoiceStatus");
const { duesByShop, openCreditInvoices, postAllocation, OUTSTANDING_SQL, COLLECTED_JOIN } = require("../utils/appDues");
const { editPendingInvoice } = require("../utils/appInvoiceEdit");
const { getISTTimestamp, getISTDate } = require("../utils/dateUtils");
const { CURRENT_STOCK_SQL } = require("../utils/appStock");
const { periodRanges } = require("../utils/periodRanges");

const PRICE_ALERT_PCT = Number(process.env.APP_PRICE_ALERT_PCT) || 10;
const APP_ROLES = ["marketing_staff", "staff"];

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const text = (v, max) => (v === undefined || v === null ? null : String(v).trim().slice(0, max) || null);
const pageArgs = (body, defaultLimit = 25) => {
  const limit = Math.min(Math.max(Number(body.limit) || defaultLimit, 1), 200);
  const page = Math.max(Number(body.page) || 1, 1);
  return { limit, page, offset: (page - 1) * limit };
};

// Latest marketing selling price per product, the same rule the mobile app uses.
const LATEST_PRICE_SQL = `
  SELECT p.product_id, p.product_name, p.mrp, pp.price_id, pp.marketing_selling_price AS price,
         ${CURRENT_STOCK_SQL('p.product_id')} AS stock_now
  FROM products p
  JOIN product_prices pp ON pp.price_id = (
    SELECT p2.price_id FROM product_prices p2
    WHERE p2.product_id = p.product_id AND p2.isActive = 1 AND p2.effective_date <= ?
    ORDER BY p2.effective_date DESC, p2.price_id DESC LIMIT 1
  )
  WHERE p.isActive = 1`;
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const trackingId = () => crypto.randomBytes(8).toString("base64url").replace(/[-_]/g, "x").slice(0, 10);

// ---------------------------------------------------------------- routes

exports.listRoutes = async (req, res) => {
  try {
    const q = text(req.body.q, 100);
    const params = [];
    let where = "r.isActive = 1";
    if (q) {
      where += " AND (r.route_name LIKE ? OR r.area LIKE ?)";
      params.push(`%${q}%`, `%${q}%`);
    }
    const [rows] = await pool.query(
      `SELECT r.route_id, r.route_name, r.area, r.description,
              DATE_FORMAT(r.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
              (SELECT COUNT(*) FROM app_shops s WHERE s.route_id = r.route_id AND s.isActive = 1) AS shop_count,
              (SELECT GROUP_CONCAT(u.name ORDER BY u.name SEPARATOR ', ')
                 FROM app_staff_routes sr JOIN users u ON u.user_id = sr.staff_id AND u.isActive = 1
                 WHERE sr.route_id = r.route_id AND sr.isActive = 1) AS staff_names
       FROM app_routes r WHERE ${where} ORDER BY r.route_name`,
      params
    );
    res.json({ routes: rows });
  } catch (error) {
    console.error("listRoutes error:", error);
    res.status(500).json({ message: "Could not load routes" });
  }
};

exports.saveRoute = async (req, res) => {
  try {
    const { route_id, userId } = req.body;
    const name = text(req.body.route_name, 255);
    if (!name) return res.status(400).json({ message: "Route name is required" });

    const [dup] = await pool.query(
      "SELECT route_id FROM app_routes WHERE isActive = 1 AND route_name = ? AND route_id <> ?",
      [name, Number(route_id) || 0]
    );
    if (dup[0]) return res.status(409).json({ message: "A route with this name already exists" });

    if (route_id) {
      await pool.query(
        "UPDATE app_routes SET route_name = ?, area = ?, description = ? WHERE route_id = ? AND isActive = 1",
        [name, text(req.body.area, 255), text(req.body.description, 1000), route_id]
      );
      await logUserActivity({ req, user_id: userId, action: `Route ${name} is edited`, reference_type: "route", reference_id: route_id });
      return res.json({ message: "Route updated", route_id });
    }

    const [result] = await pool.query(
      "INSERT INTO app_routes (route_name, area, description, isActive, created_at, created_by) VALUES (?, ?, ?, 1, ?, ?)",
      [name, text(req.body.area, 255), text(req.body.description, 1000), getISTTimestamp(), userId || null]
    );
    await logUserActivity({ req, user_id: userId, action: `Route ${name} is added`, reference_type: "route", reference_id: result.insertId });
    res.status(201).json({ message: "Route added", route_id: result.insertId });
  } catch (error) {
    console.error("saveRoute error:", error);
    res.status(500).json({ message: "Could not save the route" });
  }
};

exports.deleteRoute = async (req, res) => {
  try {
    const { route_id, userId } = req.body;
    const [[{ shops }]] = await pool.query(
      "SELECT COUNT(*) AS shops FROM app_shops WHERE route_id = ? AND isActive = 1",
      [route_id]
    );
    if (shops > 0) {
      return res.status(400).json({ message: `This route has ${shops} shop(s). Move or delete them first.` });
    }
    await pool.query("UPDATE app_routes SET isActive = 0 WHERE route_id = ?", [route_id]);
    await pool.query("UPDATE app_staff_routes SET isActive = 0 WHERE route_id = ?", [route_id]);
    await logUserActivity({ req, user_id: userId, action: `Route ${route_id} is deleted`, reference_type: "route", reference_id: route_id });
    res.json({ message: "Route deleted" });
  } catch (error) {
    console.error("deleteRoute error:", error);
    res.status(500).json({ message: "Could not delete the route" });
  }
};

// ---------------------------------------------------------------- staff and route allocation

exports.listStaff = async (req, res) => {
  try {
    const q = text(req.body.q, 100);
    const params = [APP_ROLES];
    let where = "u.isActive = 1 AND u.role IN (?)";
    if (q) {
      where += " AND (u.name LIKE ? OR u.phone LIKE ? OR u.email LIKE ?)";
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const [staff] = await pool.query(
      `SELECT u.user_id, u.name, u.role, u.phone, u.email, u.Place_Of_Allocation, u.isBlocked, u.profile_avathar,
              (SELECT DATE_FORMAT(MAX(l.created_at), '%Y-%m-%d %H:%i:%s') FROM app_activity_log l
                 WHERE l.staff_id = u.user_id AND l.action = 'login') AS last_login
       FROM users u WHERE ${where} ORDER BY u.name`,
      params
    );
    const [assignments] = await pool.query(
      `SELECT sr.staff_id, r.route_id, r.route_name
       FROM app_staff_routes sr JOIN app_routes r ON r.route_id = sr.route_id AND r.isActive = 1
       WHERE sr.isActive = 1 ORDER BY r.route_name`
    );
    const byStaff = {};
    for (const a of assignments) {
      (byStaff[a.staff_id] = byStaff[a.staff_id] || []).push({ route_id: a.route_id, route_name: a.route_name });
    }
    const versions = await versionsFor(pool, staff.map((s) => s.user_id));
    res.json({ staff: staff.map((s) => ({ ...s, routes: byStaff[s.user_id] || [], app_version: versions.get(s.user_id) || null })) });
  } catch (error) {
    console.error("listStaff error:", error);
    res.status(500).json({ message: "Could not load staff" });
  }
};

// Replaces the full set of routes a staff member works on.
exports.setStaffRoutes = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const { staff_id, route_ids, userId } = req.body;
    if (!staff_id || !Array.isArray(route_ids)) {
      return res.status(400).json({ message: "Staff and routes are required" });
    }
    const ids = [...new Set(route_ids.map(Number).filter(Boolean))];
    const now = getISTTimestamp();

    await connection.beginTransaction();
    await connection.query("UPDATE app_staff_routes SET isActive = 0 WHERE staff_id = ?", [staff_id]);
    for (const routeId of ids) {
      await connection.query(
        `INSERT INTO app_staff_routes (staff_id, route_id, isActive, assigned_at) VALUES (?, ?, 1, ?)
         ON DUPLICATE KEY UPDATE isActive = 1, assigned_at = VALUES(assigned_at)`,
        [staff_id, routeId, now]
      );
    }
    await connection.commit();
    await logUserActivity({
      req, user_id: userId, action: `Routes of staff ${staff_id} set to ${ids.length} route(s)`,
      reference_type: "user", reference_id: staff_id,
    });
    res.json({ message: "Routes allocated" });
  } catch (error) {
    await connection.rollback();
    console.error("setStaffRoutes error:", error);
    res.status(500).json({ message: "Could not allocate routes" });
  } finally {
    connection.release();
  }
};

// ---------------------------------------------------------------- shops

const SHOP_SELECT = `
  s.shop_id, s.shop_name, s.address, s.phone, s.owner_name, s.owner_phone, s.gst_number,
  s.latitude, s.longitude, s.location_source, s.route_id, r.route_name, s.added_by, u.name AS added_by_name,
  DATE_FORMAT(s.created_at, '%Y-%m-%d %H:%i:%s') AS created_at`;

const shopPeriods = periodRanges;

// Sree Kailasam Agencies, Mamood (Google Maps pin). Override with OFFICE_LAT / OFFICE_LNG in .env.
const OFFICE = {
  lat: Number(process.env.OFFICE_LAT) || 9.1645598,
  lng: Number(process.env.OFFICE_LNG) || 76.6573596,
};
// Straight-line (great-circle) kilometres from the office, NULL for a shop without a location.
const OFFICE_KM_SQL = `ROUND(IF(s.latitude IS NULL OR s.longitude IS NULL, NULL,
  6371 * 2 * ASIN(SQRT(POW(SIN(RADIANS(s.latitude - ${OFFICE.lat}) / 2), 2) +
  COS(RADIANS(${OFFICE.lat})) * COS(RADIANS(s.latitude)) * POW(SIN(RADIANS(s.longitude - ${OFFICE.lng}) / 2), 2)))), 2)`;

const parseStaff = (v) => (v ? String(v).split(";").map((x) => { const [name, phone] = x.split("|"); return { name, phone }; }) : []);

exports.listShops = async (req, res) => {
  try {
    const { route_id, staff_id } = req.body;
    const q = text(req.body.q, 100);
    const conditions = ["s.isActive = 1"];
    const params = [];
    if (route_id) { conditions.push("s.route_id = ?"); params.push(Number(route_id)); }
    if (staff_id) { conditions.push("s.added_by = ?"); params.push(Number(staff_id)); }
    if (q) {
      conditions.push("(s.shop_name LIKE ? OR s.phone LIKE ? OR s.owner_name LIKE ? OR s.owner_phone LIKE ? OR s.address LIKE ?)");
      params.push(...Array(5).fill(`%${q}%`));
    }
    const from = `FROM app_shops s JOIN app_routes r ON r.route_id = s.route_id LEFT JOIN users u ON u.user_id = s.added_by`;

    // The cards count new shops for the route, staff and search chosen, whatever period is picked for the table.
    const today = getISTDate();
    const per = shopPeriods(today);
    const baseWhere = conditions.join(" AND ");
    const [[counts]] = await pool.query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(DATE(s.created_at) BETWEEN ? AND ?), 0) AS today,
              COALESCE(SUM(DATE(s.created_at) BETWEEN ? AND ?), 0) AS week,
              COALESCE(SUM(DATE(s.created_at) BETWEEN ? AND ?), 0) AS month,
              COALESCE(SUM(DATE(s.created_at) BETWEEN ? AND ?), 0) AS last30,
              COALESCE(SUM(DATE(s.created_at) BETWEEN ? AND ?), 0) AS year
       ${from} WHERE ${baseWhere}`,
      [...per.today, ...per.week, ...per.month, ...per.last30, ...per.year, ...params]
    );
    const stats = { total: Number(counts.total), today: Number(counts.today), week: Number(counts.week), month: Number(counts.month), last30: Number(counts.last30), year: Number(counts.year) };

    // The period filter narrows the list, the map and the "In this period" card.
    let range = per[req.body.period];
    if (req.body.period === "custom" && (isDate(req.body.date_from) || isDate(req.body.date_to))) {
      range = [isDate(req.body.date_from) ? req.body.date_from : "2000-01-01", isDate(req.body.date_to) ? req.body.date_to : today];
    }
    if (range) { conditions.push("DATE(s.created_at) BETWEEN ? AND ?"); params.push(range[0], range[1]); }
    const where = conditions.join(" AND ");

    const { limit, page, offset } = pageArgs(req.body);
    const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total ${from} WHERE ${where}`, params);
    // Newest first, or by what the shop still owes (highest or lowest) across every page.
    const bySort = ["dues_desc", "dues_asc"].includes(req.body.sort);
    // Distance from the office: nearest or farthest first, shops without a location always last.
    const byDistance = ["distance_asc", "distance_desc"].includes(req.body.sort);
    const order = byDistance
      ? `(s.latitude IS NULL OR s.longitude IS NULL) ASC, ${OFFICE_KM_SQL} ${req.body.sort === "distance_desc" ? "DESC" : "ASC"}, s.shop_id DESC`
      : "s.created_at DESC, s.shop_id DESC";
    // Sorting by dues needs every matching shop's dues, so work out the page's shop ids first.
    let pageIds = null;
    if (bySort) {
      const [all] = await pool.query(`SELECT s.shop_id, s.created_at ${from} WHERE ${where}`, params);
      const owed = {};
      for (const r of await openCreditInvoices(pool, {})) owed[r.shop_id] = (owed[r.shop_id] || 0) + Number(r.owed);
      const val = (id) => Math.round((owed[id] || 0) * 100) / 100;
      const asc = req.body.sort === "dues_asc";
      all.sort((x, y) => {
        const a = val(x.shop_id), b = val(y.shop_id);
        // Lowest first among the shops that owe something; shops with no dues come last.
        if (asc && (a > 0) !== (b > 0)) return a > 0 ? -1 : 1;
        if (a !== b) return asc ? a - b : b - a;
        return new Date(y.created_at) - new Date(x.created_at) || y.shop_id - x.shop_id;
      });
      pageIds = all.slice(offset, offset + limit).map((r) => r.shop_id);
    }
    const [rows] = await pool.query(
      `SELECT ${SHOP_SELECT}, ${OFFICE_KM_SQL} AS distance_km,
              (SELECT GROUP_CONCAT(CONCAT(ru.name, '|', COALESCE(ru.phone, '')) ORDER BY ru.name SEPARATOR ';')
                 FROM app_staff_routes sr JOIN users ru ON ru.user_id = sr.staff_id
                WHERE sr.route_id = s.route_id AND sr.isActive = 1 AND ru.isActive = 1) AS route_staff
       ${from} WHERE ${where} ${pageIds ? "AND s.shop_id IN (?)" : ""} ORDER BY ${order} ${pageIds ? "" : "LIMIT ? OFFSET ?"}`,
      pageIds ? [...params, pageIds.length ? pageIds : [0]] : [...params, limit, offset]
    );
    if (pageIds) rows.sort((x, y) => pageIds.indexOf(x.shop_id) - pageIds.indexOf(y.shop_id));
    // Map view: every matching shop that has a location, not just the current page.
    const [pins] = await pool.query(
      `SELECT s.shop_id, s.shop_name, s.latitude, s.longitude, s.phone, r.route_name
       ${from} WHERE ${where} AND s.latitude IS NOT NULL LIMIT 3000`,
      params
    );
    const dues = await duesByShop(pool, rows.map((r) => r.shop_id));
    res.json({ shops: rows.map((r) => ({ ...r, route_staff: parseStaff(r.route_staff), dues: (dues[r.shop_id] || { dues: 0 }).dues })), total, page, limit, pins, stats, office: OFFICE, period: range ? { from: range[0], to: range[1] } : null });
  } catch (error) {
    console.error("listShops error:", error);
    res.status(500).json({ message: "Could not load shops" });
  }
};

exports.saveShop = async (req, res) => {
  try {
    const b = req.body;
    const lat = b.latitude === "" || b.latitude == null ? null : Number(b.latitude);
    const lng = b.longitude === "" || b.longitude == null ? null : Number(b.longitude);
    if (!b.shop_id) return res.status(400).json({ message: "Shops are added from the mobile app" });
    if (!text(b.shop_name, 255)) return res.status(400).json({ message: "Shop name is required" });
    if ((lat !== null || lng !== null) && !(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) {
      return res.status(400).json({ message: "Location is not valid" });
    }
    await pool.query(
      `UPDATE app_shops SET route_id = ?, shop_name = ?, address = ?, phone = ?, owner_name = ?, owner_phone = ?,
              gst_number = ?, latitude = ?, longitude = ?, updated_at = ?
       WHERE shop_id = ? AND isActive = 1`,
      [Number(b.route_id), text(b.shop_name, 255), text(b.address, 1000), text(b.phone, 20), text(b.owner_name, 255),
       text(b.owner_phone, 20), text(b.gst_number, 20), lat, lng, getISTTimestamp(), b.shop_id]
    );
    await logUserActivity({ req, user_id: b.userId, action: `Shop ${b.shop_name} is edited`, reference_type: "shop", reference_id: b.shop_id });
    res.json({ message: "Shop updated" });
  } catch (error) {
    console.error("saveShop error:", error);
    res.status(500).json({ message: "Could not update the shop" });
  }
};

exports.deleteShop = async (req, res) => {
  try {
    const { shop_id, userId } = req.body;
    await pool.query("UPDATE app_shops SET isActive = 0, updated_at = ? WHERE shop_id = ?", [getISTTimestamp(), shop_id]);
    await logUserActivity({ req, user_id: userId, action: `Shop ${shop_id} is deleted`, reference_type: "shop", reference_id: shop_id });
    res.json({ message: "Shop deleted" });
  } catch (error) {
    console.error("deleteShop error:", error);
    res.status(500).json({ message: "Could not delete the shop" });
  }
};

// ---------------------------------------------------------------- activity log

exports.listLogs = async (req, res) => {
  try {
    const { staff_id, from, to, action } = req.body;
    const q = text(req.body.q, 100);
    const conditions = ["1 = 1"];
    const params = [];
    if (staff_id) { conditions.push("l.staff_id = ?"); params.push(Number(staff_id)); }
    if (isDate(from)) { conditions.push("l.created_at >= ?"); params.push(`${from} 00:00:00`); }
    if (isDate(to)) { conditions.push("l.created_at <= ?"); params.push(`${to} 23:59:59`); }
    if (action) { conditions.push("l.action = ?"); params.push(String(action)); }
    if (q) { conditions.push("(l.details LIKE ? OR l.action LIKE ?)"); params.push(`%${q}%`, `%${q}%`); }
    const where = conditions.join(" AND ");

    const { limit, page, offset } = pageArgs(req.body, 50);
    const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM app_activity_log l WHERE ${where}`, params);
    const [rows] = await pool.query(
      `SELECT l.log_id, l.staff_id, u.name AS staff_name, l.action, l.details, l.latitude, l.longitude, l.device,
              DATE_FORMAT(l.created_at, '%Y-%m-%d %H:%i:%s') AS created_at
       FROM app_activity_log l LEFT JOIN users u ON u.user_id = l.staff_id
       WHERE ${where} ORDER BY l.log_id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    const [actions] = await pool.query("SELECT DISTINCT action FROM app_activity_log ORDER BY action");
    res.json({ logs: rows, total, page, limit, actions: actions.map((a) => a.action), retentionDays: RETENTION_DAYS });
  } catch (error) {
    console.error("listLogs error:", error);
    res.status(500).json({ message: "Could not load the activity log" });
  }
};

exports.purgeLogs = async (req, res) => {
  try {
    const removed = await purgeOldAppLogs();
    res.json({ message: `Removed ${removed} entries older than ${RETENTION_DAYS} days`, removed });
  } catch (error) {
    console.error("purgeLogs error:", error);
    res.status(500).json({ message: "Could not clear old entries" });
  }
};

// ---------------------------------------------------------------- invoices and settlement

exports.listInvoices = async (req, res) => {
  try {
    const { from, to, staff_id, status, flaggedOnly, priceFilter } = req.body;
    const q = text(req.body.q, 100);
    const conditions = ["1 = 1"];
    const params = [];
    if (isDate(from)) { conditions.push("i.invoice_date >= ?"); params.push(from); }
    if (isDate(to)) { conditions.push("i.invoice_date <= ?"); params.push(to); }
    if (staff_id) { conditions.push("i.staff_id = ?"); params.push(Number(staff_id)); }
    if (status === "deleted") {
      conditions.push(deletedByAdmin("i"));
    } else if (["pending", "settled", "rejected"].includes(status)) {
      conditions.push("i.status = ?");
      params.push(status);
      if (status === "settled") conditions.push(`NOT ${deletedByAdmin("i")}`);
    }
    const baseWhere = conditions.join(" AND "); // everything except the price filter, for the price counts
    const below = belowPriceSql("i");
    const above = abovePriceSql("i", PRICE_ALERT_PCT);
    if (priceFilter === "below") conditions.push(below);
    else if (priceFilter === "above") conditions.push(above);
    else if (flaggedOnly || priceFilter === "any") conditions.push(`(${below} OR ${above})`);
    if (q) { conditions.push("(i.invoice_no LIKE ? OR s.shop_name LIKE ?)"); params.push(`%${q}%`, `%${q}%`); }
    const where = conditions.join(" AND ");
    const from_ = `FROM app_invoices i
      JOIN app_shops s ON s.shop_id = i.shop_id
      JOIN users u ON u.user_id = i.staff_id
      LEFT JOIN app_routes r ON r.route_id = i.route_id`;

    const { limit, page, offset } = pageArgs(req.body);
    const [[summary]] = await pool.query(
      `SELECT COUNT(*) AS total, COALESCE(SUM(i.total_amount), 0) AS amount,
              COALESCE(SUM(i.status = 'pending'), 0) AS pending, COALESCE(SUM(${below} OR ${above}), 0) AS flagged,
              COALESCE(SUM(i.credit_amount), 0) AS credit
       ${from_} WHERE ${where}`,
      params
    );
    // The below/above counts follow the other filters but ignore the price filter itself.
    const [[priceCounts]] = await pool.query(
      `SELECT COALESCE(SUM(${below}), 0) AS below_price, COALESCE(SUM(${above}), 0) AS above_price
       ${from_} WHERE ${baseWhere}`,
      params
    );
    summary.below_price = priceCounts.below_price;
    summary.above_price = priceCounts.above_price;
    const [rows] = await pool.query(
      `SELECT i.app_invoice_id, i.invoice_no, DATE_FORMAT(i.invoice_date, '%Y-%m-%d') AS invoice_date,
              DATE_FORMAT(i.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
              i.total_amount, i.cash_amount, i.upi_amount, i.card_amount, i.credit_amount,
              i.price_diff_amount, i.max_price_diff_pct, (${below} OR ${above}) AS price_flag, ${below} AS price_below, ${above} AS price_above,
              ${statusExpr('i')} AS status, i.system_invoice_number,
              i.staff_id, u.name AS staff_name, s.shop_name, r.route_name
       ${from_} WHERE ${where} ORDER BY i.app_invoice_id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    res.json({ invoices: rows, summary, page, limit, priceAlertPct: PRICE_ALERT_PCT });
  } catch (error) {
    console.error("listInvoices error:", error);
    res.status(500).json({ message: "Could not load invoices" });
  }
};

exports.invoiceDetail = async (req, res) => {
  try {
    const id = Number(req.body.app_invoice_id);
    const [rows] = await pool.query(
      `SELECT i.*, ${statusExpr('i')} AS status, DATE_FORMAT(i.invoice_date, '%Y-%m-%d') AS invoice_date,
              DATE_FORMAT(i.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
              DATE_FORMAT(i.settled_at, '%Y-%m-%d %H:%i:%s') AS settled_at,
              u.name AS staff_name, s.shop_name, s.address, s.phone, s.owner_name, s.owner_phone, s.gst_number,
              s.latitude AS shop_latitude, s.longitude AS shop_longitude, r.route_name
       FROM app_invoices i
       JOIN app_shops s ON s.shop_id = i.shop_id
       JOIN users u ON u.user_id = i.staff_id
       LEFT JOIN app_routes r ON r.route_id = i.route_id
       WHERE i.app_invoice_id = ?`,
      [id]
    );
    if (!rows[0]) return res.status(404).json({ message: "Invoice not found" });

    const [items] = await pool.query(
      `SELECT it.item_id, it.product_id, p.product_name, it.quantity, it.system_price, it.sold_price, it.line_total,
              ${CURRENT_STOCK_SQL('it.product_id')} AS stock_now
       FROM app_invoice_items it JOIN products p ON p.product_id = it.product_id
       WHERE it.app_invoice_id = ? ORDER BY it.item_id`,
      [id]
    );
    const lines = items.map((it) => {
      const free = Number(it.sold_price) === 0; // a free replacement for a damaged piece
      const diff = free ? 0 : Number((it.sold_price - it.system_price).toFixed(2));
      const pct = !free && it.system_price > 0 ? Number(((diff / it.system_price) * 100).toFixed(2)) : 0;
      const isBelow = diff < -0.004;
      return { ...it, free, diff, diff_pct: pct, below: isBelow, high_diff: isBelow || pct >= PRICE_ALERT_PCT, stock_after: it.stock_now - it.quantity };
    });
    const [later] = await pool.query(
      `SELECT a.amount, a.cash_amount, a.upi_amount, a.card_amount, a.posted,
              DATE_FORMAT(a.created_at, '%Y-%m-%d %H:%i:%s') AS created_at, u.name AS staff_name
       FROM app_payment_allocations a JOIN app_payments p ON p.payment_id = a.payment_id
       LEFT JOIN users u ON u.user_id = p.staff_id
       WHERE a.invoice_id = ? ORDER BY a.allocation_id`,
      [id]
    );
    const [withBill] = await pool.query(
      `SELECT p.total_amount, p.cash_amount, p.upi_amount, p.card_amount
       FROM app_payments p WHERE p.with_invoice_id = ?`,
      [id]
    );
    // Edits the salesperson made from the app are in the app activity log (kept 15 days).
    const [staffEdits] = await pool.query(
      `SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at, details
       FROM app_activity_log WHERE action = 'invoice_edited' AND details LIKE ? ORDER BY log_id DESC LIMIT 5`,
      [`Invoice ${rows[0].invoice_no} edited%`]
    );
    const dues = await duesByShop(pool, [rows[0].shop_id]);
    res.json({
      invoice: rows[0], items: lines, priceAlertPct: PRICE_ALERT_PCT, staffEdits,
      collections: later, duesReceivedWithBill: withBill, shopDues: (dues[rows[0].shop_id] || { dues: 0 }).dues,
    });
  } catch (error) {
    console.error("invoiceDetail error:", error);
    res.status(500).json({ message: "Could not load the invoice" });
  }
};


// Products the office can add to an invoice while editing, with latest price and current stock.
exports.invoiceProducts = async (req, res) => {
  try {
    const [rows] = await pool.query(`${LATEST_PRICE_SQL} ORDER BY p.product_name`, [getISTDate()]);
    res.json({ products: rows });
  } catch (error) {
    console.error("invoiceProducts error:", error);
    res.status(500).json({ message: "Could not load products" });
  }
};

// Office edit of a pending invoice: lines, quantities, prices, payment and note.
// Only pending invoices can change. Every edit is written to the activity log with before and after.
exports.updateInvoice = async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const { app_invoice_id, items, payment, notes, userId } = req.body;
    await connection.beginTransaction();
    const r = await editPendingInvoice(connection, { invoiceId: Number(app_invoice_id), items, payment, notes });
    await connection.commit();
    await logUserActivity({
      req, user_id: userId,
      action: `App invoice ${r.invoiceNo} edited by office. Total ${r.oldTotal} to ${r.total}. Before: ${r.before}. After: ${r.after}`.slice(0, 480),
      reference_type: "app_invoice", reference_id: app_invoice_id,
    });
    res.json({ message: "Invoice updated", total: r.total, credit: r.credit, price_flag: r.flag });
  } catch (error) {
    await connection.rollback();
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("updateInvoice error:", error);
    res.status(500).json({ message: "Could not update the invoice" });
  } finally {
    connection.release();
  }
};

// Invoices are no longer settled one at a time. Each salesperson's day is settled together in
// App Day Settlement, where the allocation, balance, damage and payment are checked.
exports.settleInvoices = async (req, res) => {
  res.status(400).json({ message: "Invoices are settled day by day for each salesperson. Open App Day Settlement." });
};

exports.rejectInvoice = async (req, res) => {
  try {
    const { app_invoice_id, reason, userId } = req.body;
    const why = text(reason, 500);
    if (!why) return res.status(400).json({ message: "Enter a reason for rejecting" });
    const [[{ taken }]] = await pool.query(
      "SELECT COALESCE(SUM(amount), 0) AS taken FROM app_payment_allocations WHERE invoice_id = ?",
      [app_invoice_id]
    );
    if (taken > 0) {
      return res.status(400).json({ message: `Rs. ${taken} was already collected against this invoice, so it cannot be rejected. Edit it instead.` });
    }
    const [result] = await pool.query(
      `UPDATE app_invoices SET status = 'rejected', reject_reason = ?, settled_by = ?, settled_at = ?
       WHERE app_invoice_id = ? AND status = 'pending'`,
      [why, userId || null, getISTTimestamp(), app_invoice_id]
    );
    if (result.affectedRows === 0) return res.status(400).json({ message: "Only pending invoices can be rejected" });
    await logUserActivity({ req, user_id: userId, action: `App invoice ${app_invoice_id} rejected: ${why}`, reference_type: "app_invoice", reference_id: app_invoice_id });
    res.json({ message: "Invoice rejected" });
  } catch (error) {
    console.error("rejectInvoice error:", error);
    res.status(500).json({ message: "Could not reject the invoice" });
  }
};


// ---------------------------------------------------------------- dues by route, shop and month

// Unpaid credit, grouped by route, then shop, then the month of the bill. Each route carries the
// staff it is assigned to. Months older than the window are added together as "older".
exports.duesReport = async (req, res) => {
  try {
    // Columns are the last N months, or the last N days when group is "day".
    const byDay = req.body.group === "day";
    const span = byDay ? Math.min(Math.max(Number(req.body.days) || 14, 1), 90) : Math.min(Math.max(Number(req.body.months) || 6, 1), 24);
    const routeFilter = Number(req.body.route_id) || null;
    const [y, m, dd] = getISTDate().split("-").map(Number);
    const months = [];
    for (let k = 0; k < span; k++) {
      const d = byDay ? new Date(Date.UTC(y, m - 1, dd - k)) : new Date(Date.UTC(y, m - 1 - k, 1));
      const base = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      months.push(byDay ? `${base}-${String(d.getUTCDate()).padStart(2, "0")}` : base);
    }
    const bucket = (ym) => (months.includes(ym) ? ym : "older");

    const open = await openCreditInvoices(pool, { routeId: routeFilter });
    const ids = [...new Set(open.map((r) => r.shop_id))];
    const [shopRows] = ids.length ? await pool.query("SELECT shop_id, shop_name, phone, route_id FROM app_shops WHERE shop_id IN (?)", [ids]) : [[]];
    const shopInfo = new Map(shopRows.map((x) => [x.shop_id, x]));
    const grouped = new Map();
    for (const r of open) {
      const k = `${r.shop_id}|${byDay ? r.ymd : r.ym}`;
      const g = grouped.get(k) || { shop_id: r.shop_id, ym: byDay ? r.ymd : r.ym, owed: 0, bills: 0 };
      g.owed += Number(r.owed); g.bills += 1; grouped.set(k, g);
    }
    const rows = [...grouped.values()].filter((g) => shopInfo.has(g.shop_id)).map((g) => ({ ...g, ...shopInfo.get(g.shop_id) }));
    const [routeRows] = await pool.query(
      `SELECT r.route_id, r.route_name,
              (SELECT COUNT(*) FROM app_shops s WHERE s.route_id = r.route_id AND s.isActive = 1) AS shop_count
       FROM app_routes r WHERE r.isActive = 1 ${routeFilter ? "AND r.route_id = ?" : ""} ORDER BY r.route_name`,
      routeFilter ? [routeFilter] : []
    );
    const [staffRows] = await pool.query(
      `SELECT sr.route_id, u.user_id, u.name, u.phone, u.isBlocked
       FROM app_staff_routes sr JOIN users u ON u.user_id = sr.staff_id
       WHERE sr.isActive = 1 AND u.isActive = 1 ORDER BY u.name`
    );

    const empty = () => Object.fromEntries([...months, "older"].map((k) => [k, 0]));
    const routes = new Map(routeRows.map((r) => [r.route_id, {
      route_id: r.route_id, route_name: r.route_name, shop_count: Number(r.shop_count),
      staff: staffRows.filter((x) => x.route_id === r.route_id).map(({ user_id, name, phone, isBlocked }) => ({ user_id, name, phone, blocked: !!isBlocked })),
      dues: 0, bills: 0, by_month: empty(), shops: new Map(),
    }]));
    const totals = { dues: 0, bills: 0, by_month: empty(), shops_owing: 0 };
    for (const r of rows) {
      const route = routes.get(r.route_id);
      if (!route) continue; // a deleted route
      const owed = money2(r.owed), key = bucket(r.ym);
      let shop = route.shops.get(r.shop_id);
      if (!shop) { shop = { shop_id: r.shop_id, shop_name: r.shop_name, phone: r.phone, dues: 0, bills: 0, by_month: empty() }; route.shops.set(r.shop_id, shop); totals.shops_owing += 1; }
      shop.dues = money2(shop.dues + owed); shop.bills += Number(r.bills); shop.by_month[key] = money2(shop.by_month[key] + owed);
      route.dues = money2(route.dues + owed); route.bills += Number(r.bills); route.by_month[key] = money2(route.by_month[key] + owed);
      totals.dues = money2(totals.dues + owed); totals.bills += Number(r.bills); totals.by_month[key] = money2(totals.by_month[key] + owed);
    }

    // Who billed it: each person's own dues on a route, and on each shop, so two people on one route stay apart.
    const billerIds = [...new Set(open.map((r) => r.staff_id).filter(Boolean))];
    const [billerRows] = billerIds.length ? await pool.query("SELECT user_id, name, phone FROM users WHERE user_id IN (?)", [billerIds]) : [[]];
    const billers = new Map(billerRows.map((u) => [u.user_id, u]));
    const people = new Map(); // route_id -> Map(user_id -> person)
    for (const r of routes.values()) {
      const m = new Map();
      for (const st of r.staff) m.set(st.user_id, { ...st, assigned: true, dues: 0, bills: 0, shop_ids: new Set(), by_month: empty() });
      people.set(r.route_id, m);
    }
    for (const inv of open) {
      const info = shopInfo.get(inv.shop_id);
      const route = info && routes.get(info.route_id);
      if (!route) continue;
      const owed = money2(inv.owed), key = bucket(byDay ? inv.ymd : inv.ym), who = inv.staff_id || 0;
      const m = people.get(route.route_id);
      if (!m.has(who)) {
        const u = billers.get(who);
        m.set(who, { user_id: who, name: u ? u.name : "Unknown", phone: u ? u.phone : "", blocked: false, assigned: false, dues: 0, bills: 0, shop_ids: new Set(), by_month: empty() });
      }
      const p = m.get(who);
      p.dues = money2(p.dues + owed); p.bills += 1; p.shop_ids.add(inv.shop_id); p.by_month[key] = money2(p.by_month[key] + owed);
      const shop = route.shops.get(inv.shop_id);
      if (shop) {
        shop.people = shop.people || new Map();
        const sp = shop.people.get(who) || { user_id: who, name: p.name, dues: 0 };
        sp.dues = money2(sp.dues + owed); shop.people.set(who, sp);
      }
    }
    const out = [...routes.values()].map((r) => ({
      ...r, shops_owing: r.shops.size,
      people: [...people.get(r.route_id).values()].map(({ shop_ids, ...p }) => ({ ...p, shops_owing: shop_ids.size })).sort((a, b) => b.dues - a.dues || a.name.localeCompare(b.name)),
      shops: [...r.shops.values()].map((sh) => ({ ...sh, people: sh.people ? [...sh.people.values()].sort((a, b) => b.dues - a.dues) : [] })).sort((a, b) => b.dues - a.dues),
    })).sort((a, b) => b.dues - a.dues || a.route_name.localeCompare(b.route_name));
    res.json({ group: byDay ? "day" : "month", months, routes: out, totals });
  } catch (error) {
    console.error("duesReport error:", error);
    res.status(500).json({ message: "Could not load the dues report" });
  }
};
const money2 = (n) => Math.round((Number(n) || 0) * 100) / 100;


// ---------------------------------------------------------------- shops not visited lately

// A visit is a bill to the shop (the app records bills, not visits without a sale). Lists the shops whose last bill is
// at least `days` days old, or that were never billed (counted from the day they were added), most overdue first.
exports.notVisitedShops = async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.body.days) || 2, 1), 365);
    const routeId = Number(req.body.route_id) || null;
    const staffId = Number(req.body.staff_id) || null; // the salesperson who last billed the shop
    const q = text(req.body.q, 100);
    const today = getISTDate();
    const params = [today];
    const where = ["s.isActive = 1"];
    if (routeId) { where.push("s.route_id = ?"); params.push(routeId); }
    if (q) { where.push("(s.shop_name LIKE ? OR s.phone LIKE ? OR s.owner_name LIKE ?)"); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    const [all] = await pool.query(
      `SELECT s.shop_id, s.shop_name, s.phone, s.owner_name, s.route_id, r.route_name,
              DATE_FORMAT(s.created_at, '%Y-%m-%d') AS added_on,
              DATE_FORMAT(l.last_date, '%Y-%m-%d') AS last_billed, l.last_staff_id, lu.name AS last_staff_name, COALESCE(l.bills, 0) AS bills,
              DATEDIFF(?, COALESCE(l.last_date, DATE(s.created_at))) AS days_since,
              (SELECT GROUP_CONCAT(CONCAT(ru.name, '|', COALESCE(ru.phone, '')) ORDER BY ru.name SEPARATOR ';')
                 FROM app_staff_routes sr JOIN users ru ON ru.user_id = sr.staff_id
                WHERE sr.route_id = s.route_id AND sr.isActive = 1 AND ru.isActive = 1) AS route_staff
       FROM app_shops s
       JOIN app_routes r ON r.route_id = s.route_id
       LEFT JOIN (
         SELECT shop_id, MAX(invoice_date) AS last_date, COUNT(*) AS bills,
                CAST(SUBSTRING_INDEX(GROUP_CONCAT(staff_id ORDER BY invoice_date DESC, app_invoice_id DESC), ',', 1) AS UNSIGNED) AS last_staff_id
         FROM app_invoices WHERE status <> 'rejected' GROUP BY shop_id
       ) l ON l.shop_id = s.shop_id
       LEFT JOIN users lu ON lu.user_id = l.last_staff_id
       WHERE ${where.join(" AND ")}`,
      params
    );
    const base = staffId ? all.filter((x) => x.last_staff_id === staffId) : all;
    const rows = base.filter((x) => Number(x.days_since) >= days);
    rows.sort((a, b) => Number(b.days_since) - Number(a.days_since) || a.shop_name.localeCompare(b.shop_name));
    const count = (n) => base.filter((x) => Number(x.days_since) >= n).length;
    const summary = { total_shops: base.length, d2: count(2), d3: count(3), d7: count(7), d15: count(15), d30: count(30), never_billed: base.filter((x) => !x.last_billed).length };

    const { limit, offset, page } = pageArgs(req.body, 25);
    const pageRows = rows.slice(offset, offset + limit);
    const dues = await duesByShop(pool, pageRows.map((r) => r.shop_id));
    res.json({
      days, total: rows.length, page, limit, summary,
      shops: pageRows.map((r) => ({
        shop_id: r.shop_id, shop_name: r.shop_name, phone: r.phone, owner_name: r.owner_name, route_name: r.route_name, added_on: r.added_on,
        last_billed: r.last_billed, last_staff_name: r.last_staff_name, bills: Number(r.bills), days_since: Number(r.days_since),
        never_billed: !r.last_billed, route_staff: parseStaff(r.route_staff), dues: (dues[r.shop_id] || { dues: 0 }).dues,
      })),
    });
  } catch (error) {
    console.error("notVisitedShops error:", error);
    res.status(500).json({ message: "Could not load the shops" });
  }
};
