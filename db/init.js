const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

function getDbPath() {
  const configured = process.env.SQLITE_DB_PATH;
  if (configured && configured.trim()) {
    return path.resolve(process.cwd(), configured.trim());
  }
  return path.resolve(process.cwd(), "civicfix.db");
}

function openDatabase() {
  const dbPath = getDbPath();
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA journal_mode = WAL;");
  return { db, dbPath };
}

function ensureSchemaAndSeed(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_account (
      user_id INTEGER PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      mobile TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('citizen', 'admin')),
      preferred_lang TEXT NOT NULL DEFAULT 'en' CHECK(preferred_lang IN ('en', 'kn', 'hi')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS department (
      department_id INTEGER PRIMARY KEY,
      department_name TEXT NOT NULL UNIQUE,
      contact_email TEXT NOT NULL UNIQUE,
      office_location TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ward (
      ward_id INTEGER PRIMARY KEY,
      ward_number INTEGER NOT NULL UNIQUE,
      ward_name TEXT NOT NULL,
      zone_name TEXT NOT NULL,
      city TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS category (
      category_id INTEGER PRIMARY KEY,
      category_name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL,
      default_department_id INTEGER NOT NULL REFERENCES department(department_id)
    );

    CREATE TABLE IF NOT EXISTS complaint (
      complaint_id INTEGER PRIMARY KEY,
      complaint_code TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT NOT NULL CHECK(length(trim(description)) >= 20),
      location TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending', 'In Progress', 'Resolved')),
      estimated_cost REAL NOT NULL DEFAULT 0 CHECK(estimated_cost >= 0),
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      user_id INTEGER NOT NULL REFERENCES user_account(user_id),
      category_id INTEGER NOT NULL REFERENCES category(category_id),
      ward_id INTEGER NOT NULL REFERENCES ward(ward_id)
    );

    CREATE TABLE IF NOT EXISTS complaint_photo (
      complaint_id INTEGER NOT NULL REFERENCES complaint(complaint_id) ON DELETE CASCADE,
      photo_path TEXT NOT NULL,
      file_format TEXT NOT NULL CHECK(file_format IN ('jpg', 'jpeg', 'png')),
      size_kb INTEGER NOT NULL CHECK(size_kb > 0 AND size_kb <= 5120),
      uploaded_at TEXT NOT NULL,
      PRIMARY KEY (complaint_id, photo_path)
    );

    CREATE TABLE IF NOT EXISTS status_history (
      complaint_id INTEGER NOT NULL REFERENCES complaint(complaint_id) ON DELETE CASCADE,
      seq_no INTEGER NOT NULL,
      old_status TEXT,
      new_status TEXT NOT NULL CHECK(new_status IN ('Pending', 'In Progress', 'Resolved')),
      changed_by INTEGER NOT NULL REFERENCES user_account(user_id),
      changed_at TEXT NOT NULL,
      note TEXT,
      PRIMARY KEY (complaint_id, seq_no)
    );

    CREATE TABLE IF NOT EXISTS complaint_assignment (
      complaint_id INTEGER NOT NULL REFERENCES complaint(complaint_id) ON DELETE CASCADE,
      department_id INTEGER NOT NULL REFERENCES department(department_id),
      admin_id INTEGER NOT NULL REFERENCES user_account(user_id),
      assigned_date TEXT NOT NULL,
      remarks TEXT,
      PRIMARY KEY (complaint_id, department_id, admin_id)
    );

    CREATE TABLE IF NOT EXISTS citizen_feedback (
      complaint_id INTEGER NOT NULL REFERENCES complaint(complaint_id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES user_account(user_id),
      score INTEGER NOT NULL CHECK(score BETWEEN 1 AND 5),
      feedback_comment TEXT,
      submitted_at TEXT NOT NULL,
      PRIMARY KEY (complaint_id, user_id)
    );

    CREATE VIEW IF NOT EXISTS vw_category_resolution_dashboard AS
    SELECT
      c.category_id,
      c.category_name,
      COUNT(cp.complaint_id) AS total_reports,
      SUM(CASE WHEN cp.status = 'Resolved' THEN 1 ELSE 0 END) AS resolved_reports,
      COALESCE(SUM(cp.estimated_cost), 0) AS total_budget,
      ROUND(AVG(cf.score), 2) AS avg_feedback_score
    FROM category c
    LEFT JOIN complaint cp ON cp.category_id = c.category_id
    LEFT JOIN citizen_feedback cf ON cf.complaint_id = cp.complaint_id
    GROUP BY c.category_id, c.category_name;
  `);

  const userCount = db.prepare("SELECT COUNT(*) AS cnt FROM user_account").get().cnt;
  if (userCount > 0) {
    return;
  }

  db.exec("BEGIN");
  try {
    const insertUser = db.prepare(
      `INSERT INTO user_account (user_id, full_name, email, mobile, password_hash, role, preferred_lang, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const users = [
      [1, "Aarav Sharma", "aarav.sharma@civic.in", "9845011101", "hash_aarav_1", "citizen", "en", "2026-01-05"],
      [2, "Meera Nair", "meera.nair@civic.in", "9845011102", "hash_meera_2", "citizen", "kn", "2026-01-08"],
      [3, "Rohan Verma", "rohan.verma@civic.in", "9845011103", "hash_rohan_3", "citizen", "hi", "2026-01-12"],
      [4, "Divya Kulkarni", "divya.k@civic.in", "9845011104", "hash_divya_4", "citizen", "kn", "2026-01-15"],
      [10, "Vikram Rao", "vikram.rao@bbmp.gov.in", "9845099910", "hash_admin_10", "admin", "en", "2026-01-01"],
      [11, "Ananya Iyer", "ananya.iyer@bbmp.gov.in", "9845099911", "hash_admin_11", "admin", "en", "2026-01-02"]
    ];
    for (const u of users) insertUser.run(...u);

    const insertDept = db.prepare(
      `INSERT INTO department (department_id, department_name, contact_email, office_location) VALUES (?, ?, ?, ?)`
    );
    const depts = [
      [1, "Roads & Infrastructure", "roads@civicfix.gov.in", "Hudson Circle Annex, Block B"],
      [2, "Water Supply & Drainage", "water@civicfix.gov.in", "Cauvery Bhavan, Floor 3"],
      [3, "Street Lighting & Electrical", "lighting@civicfix.gov.in", "MG Road Utility Wing"],
      [4, "Solid Waste Management", "swm@civicfix.gov.in", "Jayanagar Civic Kendra"]
    ];
    for (const d of depts) insertDept.run(...d);

    const insertWard = db.prepare(
      `INSERT INTO ward (ward_id, ward_number, ward_name, zone_name, city) VALUES (?, ?, ?, ?, ?)`
    );
    const wards = [
      [1, 12, "Indiranagar", "East Zone", "Bengaluru"],
      [2, 24, "Jayanagar", "South Zone", "Bengaluru"],
      [3, 38, "Malleshwaram", "West Zone", "Bengaluru"],
      [4, 45, "Yelahanka", "North Zone", "Bengaluru"]
    ];
    for (const w of wards) insertWard.run(...w);

    const insertCat = db.prepare(
      `INSERT INTO category (category_id, category_name, description, default_department_id) VALUES (?, ?, ?, ?)`
    );
    const cats = [
      [1, "Potholes & Road Damage", "Damaged asphalt, potholes, and sunken manholes", 1],
      [2, "Water Leakage & Sewage", "Burst water pipes, blocked stormwater drains, and sewage overflow", 2],
      [3, "Streetlight Outage", "Non-functional street lamps and exposed electrical poles", 3],
      [4, "Garbage & Illegal Dumping", "Uncollected municipal waste and open dumping spots", 4]
    ];
    for (const c of cats) insertCat.run(...c);

    const insertComplaint = db.prepare(
      `INSERT INTO complaint (complaint_id, complaint_code, title, description, location, status, estimated_cost, created_at, resolved_at, user_id, category_id, ward_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const complaints = [
      [1, "CF1001", "Deep pothole near 100ft Road junction", "Large pothole causing traffic bottlenecks and two-wheeler skids near CMH signal.", "100ft Road, Indiranagar", "Resolved", 18500, "2026-02-01", "2026-02-06", 1, 1, 1],
      [2, "CF1002", "Burst drinking water main on 4th Block", "Continuous clean water leakage flooding the footpath since early morning.", "11th Main, Jayanagar 4th Block", "In Progress", 24000, "2026-02-10", null, 2, 2, 2],
      [3, "CF1003", "Five consecutive streetlights off", "Entire stretch from 8th Cross to Sampige Road is pitch dark after 7 PM.", "8th Cross, Malleshwaram", "Pending", 9500, "2026-02-14", null, 3, 3, 3],
      [4, "CF1004", "Overflowing community waste bin", "Garbage has not been cleared for four days, creating foul odor near school.", "NES Circle, Yelahanka", "Resolved", 4200, "2026-02-15", "2026-02-17", 4, 4, 4],
      [5, "CF1005", "Stormwater drain slab broken", "Concrete drain cover collapsed near bus stop posing hazard to pedestrians.", "12th Main, Indiranagar", "Pending", 15000, "2026-02-18", null, 1, 1, 1]
    ];
    for (const cp of complaints) insertComplaint.run(...cp);

    const insertPhoto = db.prepare(
      `INSERT INTO complaint_photo (complaint_id, photo_path, file_format, size_kb, uploaded_at) VALUES (?, ?, ?, ?, ?)`
    );
    const photos = [
      [1, "/uploads/cf1001_1.jpg", "jpg", 420, "2026-02-01"],
      [2, "/uploads/cf1002_1.png", "png", 860, "2026-02-10"],
      [3, "/uploads/cf1003_1.jpeg", "jpeg", 510, "2026-02-14"]
    ];
    for (const p of photos) insertPhoto.run(...p);

    const insertHistory = db.prepare(
      `INSERT INTO status_history (complaint_id, seq_no, old_status, new_status, changed_by, changed_at, note) VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const history = [
      [1, 1, null, "Pending", 1, "2026-02-01", "Submitted via web app"],
      [1, 2, "Pending", "In Progress", 10, "2026-02-03", "Patching crew dispatched"],
      [1, 3, "In Progress", "Resolved", 10, "2026-02-06", "Asphalt resurfacing completed"],
      [2, 1, null, "Pending", 2, "2026-02-10", "Submitted via web app"],
      [2, 2, "Pending", "In Progress", 11, "2026-02-11", "Valve shutoff and pipe repair underway"],
      [3, 1, null, "Pending", 3, "2026-02-14", "Submitted via web app"],
      [4, 1, null, "Pending", 4, "2026-02-15", "Submitted via web app"],
      [4, 2, "Pending", "Resolved", 11, "2026-02-17", "Cleared and sanitized"],
      [5, 1, null, "Pending", 1, "2026-02-18", "Submitted via web app"]
    ];
    for (const h of history) insertHistory.run(...h);

    const insertAssign = db.prepare(
      `INSERT INTO complaint_assignment (complaint_id, department_id, admin_id, assigned_date, remarks) VALUES (?, ?, ?, ?, ?)`
    );
    const assigns = [
      [1, 1, 10, "2026-02-02", "Priority arterial road repair"],
      [2, 2, 11, "2026-02-10", "Emergency water main team assigned"],
      [3, 3, 10, "2026-02-15", "Scheduled feeder line inspection"],
      [4, 4, 11, "2026-02-16", "Morning compactor route added"]
    ];
    for (const a of assigns) insertAssign.run(...a);

    const insertFeedback = db.prepare(
      `INSERT INTO citizen_feedback (complaint_id, user_id, score, feedback_comment, submitted_at) VALUES (?, ?, ?, ?, ?)`
    );
    const feedbacks = [
      [1, 1, 5, "Repaired neatly within 5 days.", "2026-02-07"],
      [4, 4, 4, "Waste cleared quickly after follow-up.", "2026-02-18"]
    ];
    for (const f of feedbacks) insertFeedback.run(...f);

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

module.exports = { getDbPath, openDatabase, ensureSchemaAndSeed };

if (require.main === module) {
  const { db, dbPath } = openDatabase();
  ensureSchemaAndSeed(db);
  console.log(`SQLite database ready at: ${dbPath}`);
  db.close();
}
