const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { openDatabase, ensureSchemaAndSeed } = require("./db/init");

function loadDotEnv() {
  const envFile = path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(envFile)) return;
  const lines = fs.readFileSync(envFile, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadDotEnv();

const { db, dbPath } = openDatabase();
ensureSchemaAndSeed(db);

const TABLES = [
  "user_account",
  "department",
  "ward",
  "category",
  "complaint",
  "complaint_photo",
  "status_history",
  "complaint_assignment",
  "citizen_feedback"
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

const RA_QUERIES = [
  {
    id: "RA-1",
    category: "Selection & Projection",
    title: "Pending High-Cost Complaints (> ₹10,000)",
    algebra: "π complaint_code, title, location, estimated_cost (σ status='Pending' ∧ estimated_cost > 10000 (COMPLAINT))",
    sql: `SELECT complaint_code, title, location, estimated_cost
FROM complaint
WHERE status = 'Pending' AND estimated_cost > 10000
ORDER BY estimated_cost DESC;`
  },
  {
    id: "RA-2",
    category: "Joins",
    title: "Complaints with Category, Ward & Citizen Details",
    algebra: "π complaint_code, title, category_name, ward_name, full_name, status (COMPLAINT ⋈ CATEGORY ⋈ WARD ⋈ USER_ACCOUNT)",
    sql: `SELECT c.complaint_code, c.title, cat.category_name, w.ward_name, u.full_name AS citizen_name, c.status
FROM complaint c
JOIN category cat ON c.category_id = cat.category_id
JOIN ward w ON c.ward_id = w.ward_id
JOIN user_account u ON c.user_id = u.user_id
ORDER BY c.complaint_id DESC;`
  },
  {
    id: "RA-3",
    category: "Joins",
    title: "Department Assignments & Admin Handlers",
    algebra: "π complaint_code, department_name, full_name, assigned_date (COMPLAINT ⋈ COMPLAINT_ASSIGNMENT ⋈ DEPARTMENT ⋈ USER_ACCOUNT)",
    sql: `SELECT c.complaint_code, d.department_name, u.full_name AS admin_name, ca.assigned_date, ca.remarks
FROM complaint_assignment ca
JOIN complaint c ON ca.complaint_id = c.complaint_id
JOIN department d ON ca.department_id = d.department_id
JOIN user_account u ON ca.admin_id = u.user_id
ORDER BY ca.assigned_date DESC;`
  },
  {
    id: "RA-4",
    category: "Aggregation",
    title: "Ward-wise Complaint Count & Total Estimated Budget",
    algebra: "γ ward_name; COUNT(complaint_id) → total_complaints, SUM(estimated_cost) → total_budget (WARD ⟕ COMPLAINT)",
    sql: `SELECT w.ward_number, w.ward_name, COUNT(c.complaint_id) AS total_complaints,
       COALESCE(SUM(c.estimated_cost), 0) AS total_budget
FROM ward w
LEFT JOIN complaint c ON w.ward_id = c.ward_id
GROUP BY w.ward_id, w.ward_number, w.ward_name
ORDER BY total_complaints DESC, w.ward_number ASC;`
  },
  {
    id: "RA-5",
    category: "Set Difference",
    title: "Complaints Without Any Uploaded Photos",
    algebra: "(π complaint_id, complaint_code, title (COMPLAINT)) − (π complaint_id, complaint_code, title (COMPLAINT ⋈ COMPLAINT_PHOTO))",
    sql: `SELECT c.complaint_id, c.complaint_code, c.title, c.status
FROM complaint c
WHERE NOT EXISTS (
  SELECT 1 FROM complaint_photo p WHERE p.complaint_id = c.complaint_id
)
ORDER BY c.complaint_id;`
  },
  {
    id: "RA-6",
    category: "Aggregation",
    title: "Category Resolution Dashboard View",
    algebra: "γ category_name; COUNT(complaint_id), SUM(resolved), SUM(estimated_cost), AVG(score) (CATEGORY ⟕ COMPLAINT ⟕ CITIZEN_FEEDBACK)",
    sql: `SELECT category_name, total_reports, resolved_reports, total_budget, avg_feedback_score
FROM vw_category_resolution_dashboard
ORDER BY total_reports DESC;`
  }
];

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function isReadOnlySql(sql) {
  const cleaned = String(sql || "").trim().replace(/;+\s*$/, "");
  if (!cleaned) return { ok: false, error: "SQL query cannot be empty." };
  // Reject multiple statements separated by semicolons outside strings
  if (cleaned.includes(";")) {
    return { ok: false, error: "Only a single read-only SQL statement is allowed." };
  }
  const upper = cleaned.toUpperCase();
  const allowedStart = /^(SELECT|WITH|PRAGMA|EXPLAIN)\b/.test(upper);
  if (!allowedStart) {
    return { ok: false, error: "Only read-only SELECT, WITH, PRAGMA, or EXPLAIN queries are permitted." };
  }
  const forbidden = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM|REINDEX)\b/;
  if (forbidden.test(upper)) {
    return { ok: false, error: "Write or DDL statements are blocked in the read-only SQL console." };
  }
  return { ok: true, sql: cleaned };
}

async function handleApi(req, res, urlObj) {
  const apiPath = urlObj.pathname.replace(/^\/api\/?/, "");
  const method = req.method;

  if (method === "GET" && apiPath === "health") {
    const tables = {};
    for (const table of TABLES) {
      const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get();
      tables[table.toUpperCase()] = row.cnt;
    }
    return sendJson(res, 200, {
      engine: `SQLite (${path.basename(dbPath)})`,
      dbPath,
      tables
    });
  }

  if (method === "GET" && apiPath === "meta") {
    const categories = db.prepare("SELECT category_id, category_name FROM category ORDER BY category_id").all();
    const wards = db.prepare("SELECT ward_id, ward_number, ward_name FROM ward ORDER BY ward_number").all();
    const citizens = db.prepare("SELECT user_id, full_name FROM user_account WHERE role = 'citizen' ORDER BY user_id").all();
    const admins = db.prepare("SELECT user_id, full_name FROM user_account WHERE role = 'admin' ORDER BY user_id").all();
    return sendJson(res, 200, { categories, wards, citizens, admins });
  }

  if (method === "GET" && apiPath.startsWith("tables/")) {
    const table = apiPath.slice(7).toLowerCase();
    if (!TABLES.includes(table)) return sendJson(res, 404, { error: "Unknown table" });
    const rows = db.prepare(`SELECT * FROM ${table} LIMIT 1000`).all();
    const pragmaCols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    const cols = rows.length ? Object.keys(rows[0]) : pragmaCols;
    return sendJson(res, 200, { table: table.toUpperCase(), count: rows.length, cols, rows });
  }

  if (method === "GET" && apiPath === "complaints") {
    const q = urlObj.searchParams;
    const where = [];
    const params = [];

    if (q.get("status")) {
      where.push("c.status = ?");
      params.push(q.get("status"));
    }
    if (q.get("category")) {
      where.push("c.category_id = ?");
      params.push(Number(q.get("category")));
    }
    if (q.get("search")) {
      where.push("(c.complaint_code LIKE ? OR c.title LIKE ? OR c.location LIKE ?)");
      const like = `%${q.get("search").trim()}%`;
      params.push(like, like, like);
    }

    const sql = `
      SELECT
        c.complaint_id, c.complaint_code, c.title, c.location, c.status,
        c.estimated_cost, c.created_at, c.resolved_at,
        cat.category_name, w.ward_number, w.ward_name,
        u.full_name AS citizen_name, u.email AS citizen_email,
        (SELECT COUNT(*) FROM complaint_photo p WHERE p.complaint_id = c.complaint_id) AS photos
      FROM complaint c
      JOIN category cat ON c.category_id = cat.category_id
      JOIN ward w ON c.ward_id = w.ward_id
      JOIN user_account u ON c.user_id = u.user_id
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY c.complaint_id DESC
    `;
    const rows = db.prepare(sql).all(...params);
    return sendJson(res, 200, rows);
  }

  if (method === "POST" && apiPath === "complaints") {
    const b = await readJsonBody(req);
    if (!b.title || !b.description || String(b.description).trim().length < 20 || !b.location) {
      return sendJson(res, 400, { error: "Enter a title, location, and description of at least 20 characters." });
    }
    const citizen = db
      .prepare("SELECT user_id FROM user_account WHERE user_id = ? AND role = 'citizen'")
      .get(Number(b.user_id));
    if (!citizen) return sendJson(res, 400, { error: "Select a valid citizen." });

    const today = new Date().toISOString().slice(0, 10);
    db.exec("BEGIN");
    try {
      const maxRow = db.prepare("SELECT COALESCE(MAX(complaint_id), 0) AS max_id FROM complaint").get();
      const id = maxRow.max_id + 1;
      const code = `CF${1000 + id}`;

      db.prepare(`
        INSERT INTO complaint (
          complaint_id, complaint_code, title, description, location, status,
          estimated_cost, created_at, resolved_at, user_id, category_id, ward_id
        ) VALUES (?, ?, ?, ?, ?, 'Pending', ?, ?, NULL, ?, ?, ?)
      `).run(
        id,
        code,
        String(b.title).trim(),
        String(b.description).trim(),
        String(b.location).trim(),
        Number(b.estimated_cost || 0),
        today,
        Number(b.user_id),
        Number(b.category_id),
        Number(b.ward_id)
      );

      db.prepare(`
        INSERT INTO status_history (complaint_id, seq_no, old_status, new_status, changed_by, changed_at, note)
        VALUES (?, 1, NULL, 'Pending', ?, ?, 'Submitted via web app')
      `).run(id, Number(b.user_id), today);

      db.exec("COMMIT");
      return sendJson(res, 201, { complaint_id: id, complaint_code: code, status: "Pending" });
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  const statusMatch = apiPath.match(/^complaints\/(\d+)\/status$/);
  if (method === "PATCH" && statusMatch) {
    const id = Number(statusMatch[1]);
    const b = await readJsonBody(req);
    if (!["Pending", "In Progress", "Resolved"].includes(b.status)) {
      return sendJson(res, 400, { error: "Invalid status." });
    }
    const existing = db.prepare("SELECT status FROM complaint WHERE complaint_id = ?").get(id);
    if (!existing) return sendJson(res, 404, { error: "Complaint not found" });

    const today = new Date().toISOString().slice(0, 10);
    const resolved = b.status === "Resolved" ? today : null;

    db.exec("BEGIN");
    try {
      db.prepare("UPDATE complaint SET status = ?, resolved_at = ? WHERE complaint_id = ?").run(b.status, resolved, id);
      const seqRow = db
        .prepare("SELECT COALESCE(MAX(seq_no), 0) AS max_seq FROM status_history WHERE complaint_id = ?")
        .get(id);
      db.prepare(`
        INSERT INTO status_history (complaint_id, seq_no, old_status, new_status, changed_by, changed_at, note)
        VALUES (?, ?, ?, ?, ?, ?, 'Updated via Admin Panel')
      `).run(id, seqRow.max_seq + 1, existing.status, b.status, Number(b.admin_id || 10), today);

      db.exec("COMMIT");
      return sendJson(res, 200, { complaint_id: id, status: b.status, resolved_at: resolved });
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  const deleteMatch = apiPath.match(/^complaints\/(\d+)$/);
  if (method === "DELETE" && deleteMatch) {
    const id = Number(deleteMatch[1]);
    const result = db.prepare("DELETE FROM complaint WHERE complaint_id = ?").run(id);
    return result.changes > 0
      ? sendJson(res, 200, { deleted: id })
      : sendJson(res, 404, { error: "Not found" });
  }

  if (method === "GET" && apiPath === "ra") {
    const results = RA_QUERIES.map((q) => {
      const stmt = db.prepare(q.sql);
      const rows = stmt.all();
      const cols = rows.length ? Object.keys(rows[0]) : [];
      return { ...q, cols, rows, rowCount: rows.length };
    });
    return sendJson(res, 200, results);
  }

  if (method === "POST" && apiPath === "query") {
    const b = await readJsonBody(req);
    const check = isReadOnlySql(b.sql);
    if (!check.ok) return sendJson(res, 400, { error: check.error });

    const roDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = roDb.prepare(check.sql).all();
      return sendJson(res, 200, { rows, rowCount: rows.length });
    } finally {
      roDb.close();
    }
  }

  return sendJson(res, 404, { error: "Route not found" });
}

function serveStatic(res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const allowed = new Set(["index.html", "er_diagram.svg", "relational_diagram.svg"]);
  if (!allowed.has(rel)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }
  const fullPath = path.resolve(process.cwd(), rel);
  const ext = path.extname(fullPath);
  res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    return res.end();
  }

  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (urlObj.pathname.startsWith("/api/")) {
      return await handleApi(req, res, urlObj);
    }
    return serveStatic(res, urlObj.pathname);
  } catch (err) {
    console.error("CivicFix server error:", err);
    return sendJson(res, 500, { error: err.message || "Internal server error" });
  }
});

const PORT = Number(process.env.PORT || 5050);
const HOST = process.env.HOST || "0.0.0.0";

server.listen(PORT, HOST, () => {
  console.log(`CivicFix SQLite server running at http://localhost:${PORT}`);
  console.log(`Connected SQLite DB: ${dbPath}`);
});
