const pool = require("../config/db");
const { getISTTimestamp } = require("./dateUtils");
const LATEST = require("../config/appVersion");

// Which version of the phone app each salesperson last used. The app sends x-app-build / x-app-version with every call;
// an app from before this existed sends nothing, which is stored as build 0 ("old, version not reported").
const CREATE_SQL = `CREATE TABLE IF NOT EXISTS app_staff_versions (
  staff_id INT NOT NULL,
  app_version VARCHAR(30) DEFAULT NULL,
  app_build INT NOT NULL DEFAULT 0,
  last_seen DATETIME NOT NULL,
  PRIMARY KEY (staff_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

let ready = null;
const ensureTable = () => {
  if (!ready) ready = pool.query(CREATE_SQL).catch((e) => { ready = null; throw e; });
  return ready;
};

const seen = new Map(); // staff_id -> { build, at }
const WRITE_EVERY_MS = 30 * 60 * 1000;

// Never throws and never waits: a failure here must not touch the request being served.
const noteVersion = (req, staffId) => {
  (async () => {
    const build = Math.max(0, parseInt(req.headers["x-app-build"], 10) || 0);
    const version = build > 0 ? String(req.headers["x-app-version"] || "").slice(0, 30) || null : null;
    const prev = seen.get(staffId);
    if (prev && prev.build === build && Date.now() - prev.at < WRITE_EVERY_MS) return;
    await ensureTable();
    await pool.query(
      `INSERT INTO app_staff_versions (staff_id, app_version, app_build, last_seen) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE app_version = VALUES(app_version), app_build = VALUES(app_build), last_seen = VALUES(last_seen)`,
      [staffId, version, build, getISTTimestamp()]
    );
    seen.set(staffId, { build, at: Date.now() });
  })().catch((e) => console.error("app version note failed:", e.message));
};

const describe = (row) => {
  if (!row) return null;
  const build = Number(row.app_build) || 0;
  return {
    version: row.app_version || null,
    build,
    last_seen: row.last_seen,
    latest_version: LATEST.version,
    latest_build: LATEST.build,
    outdated: build < LATEST.build,
  };
};

// { staff_id: description } for the given salespeople.
const versionsFor = async (db, staffIds) => {
  const out = new Map();
  if (!staffIds.length) return out;
  try {
    await ensureTable();
    const [rows] = await db.query(
      "SELECT staff_id, app_version, app_build, DATE_FORMAT(last_seen, '%Y-%m-%d %H:%i') AS last_seen FROM app_staff_versions WHERE staff_id IN (?)",
      [staffIds]
    );
    rows.forEach((r) => out.set(r.staff_id, describe(r)));
  } catch (e) {
    console.error("app versions read failed:", e.message);
  }
  return out;
};

module.exports = { noteVersion, versionsFor, ensureTable };
