const TABLES = [
  "user_account", "department", "ward", "category", "complaint",
  "complaint_photo", "complaint_assignment", "status_history", "citizen_feedback"
];

function env() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variable.");
  return { url: url.replace(/\/$/, ""), key };
}
async function db(path, options = {}) {
  const { url, key } = env();
  const response = await fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation",
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) throw new Error(data?.message || data?.hint || data?.details || `Supabase returned HTTP ${response.status}`);
  return data;
}
const json = (res, status, data) => res.status(status).json(data);

module.exports = async function handler(req, res) {
  try {
    const path = (req.query.path || []).join("/");
    const method = req.method;

    if (method === "GET" && path === "health") {
      const tables = {};
      for (const table of TABLES) {
        const rows = await db(`${table}?select=*&limit=1`, { headers: { Prefer: "count=exact" } });
        // Count is obtained with a HEAD request to avoid transferring table contents.
        const { url, key } = env();
        const r = await fetch(`${url}/rest/v1/${table}?select=*&limit=1`, {
          method: "HEAD", headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: "count=exact" }
        });
        const range = r.headers.get("content-range") || "*/0";
        tables[table.toUpperCase()] = Number(range.split("/")[1]) || rows.length;
      }
      return json(res, 200, { engine: "Supabase PostgreSQL", tables });
    }

    if (method === "GET" && path === "meta") {
      const [categories, wards, citizens, admins] = await Promise.all([
        db("category?select=category_id,category_name&order=category_id"),
        db("ward?select=ward_id,ward_number,ward_name&order=ward_number"),
        db("user_account?select=user_id,full_name&role=eq.citizen&order=user_id"),
        db("user_account?select=user_id,full_name&role=eq.admin&order=user_id")
      ]);
      return json(res, 200, { categories, wards, citizens, admins });
    }

    if (method === "GET" && path.startsWith("tables/")) {
      const table = path.slice(7).toLowerCase();
      if (!TABLES.includes(table)) return json(res, 404, { error: "Unknown table" });
      const rows = await db(`${table}?select=*&limit=1000`);
      return json(res, 200, { table: table.toUpperCase(), count: rows.length, cols: rows.length ? Object.keys(rows[0]) : [], rows });
    }

    if (method === "GET" && path === "complaints") {
      const q = new URL(req.url, "https://vercel.local").searchParams;
      const filters = ["select=complaint_id,complaint_code,title,location,status,estimated_cost,created_at,resolved_at,category(category_name),ward(ward_number,ward_name),user_account(full_name,email),complaint_photo(count)", "order=complaint_id.desc"];
      if (q.get("status")) filters.push(`status=eq.${encodeURIComponent(q.get("status"))}`);
      if (q.get("category")) filters.push(`category_id=eq.${encodeURIComponent(q.get("category"))}`);
      if (q.get("search")) {
        const s = q.get("search").replace(/[(),]/g, " ");
        filters.push(`or=(complaint_code.ilike.*${encodeURIComponent(s)}*,title.ilike.*${encodeURIComponent(s)}*)`);
      }
      const rows = await db(`complaint?${filters.join("&")}`);
      const normalized = rows.map(r => ({
        ...r, category_name: r.category?.category_name || "",
        ward_number: r.ward?.ward_number, ward_name: r.ward?.ward_name,
        citizen_name: r.user_account?.full_name, citizen_email: r.user_account?.email,
        photos: Array.isArray(r.complaint_photo) ? r.complaint_photo.length : 0
      }));
      return json(res, 200, normalized);
    }

    if (method === "POST" && path === "complaints") {
      const b = req.body || {};
      if (!b.title || !b.description || String(b.description).trim().length < 20 || !b.location) {
        return json(res, 400, { error: "Enter a title, location, and description of at least 20 characters." });
      }
      const users = await db(`user_account?select=user_id&user_id=eq.${Number(b.user_id)}&role=eq.citizen`);
      if (!users.length) return json(res, 400, { error: "Select a valid citizen." });
      const max = await db("complaint?select=complaint_id&order=complaint_id.desc&limit=1");
      const id = (max[0]?.complaint_id || 0) + 1;
      const code = `CF${1000 + id}`;
      const today = new Date().toISOString().slice(0, 10);
      const created = await db("complaint", { method: "POST", body: JSON.stringify({
        complaint_id: id, complaint_code: code, title: String(b.title).trim(),
        description: String(b.description).trim(), location: String(b.location).trim(),
        status: "Pending", estimated_cost: Number(b.estimated_cost || 0), created_at: today,
        resolved_at: null, user_id: Number(b.user_id), category_id: Number(b.category_id), ward_id: Number(b.ward_id)
      })});
      await db("status_history", { method: "POST", body: JSON.stringify({
        complaint_id: id, seq_no: 1, old_status: null, new_status: "Pending",
        changed_by: Number(b.user_id), changed_at: today, note: "Submitted via web app"
      })});
      return json(res, 201, { complaint_id: id, complaint_code: code, status: "Pending", record: created?.[0] });
    }

    const statusMatch = path.match(/^complaints\/(\d+)\/status$/);
    if (method === "PATCH" && statusMatch) {
      const id = Number(statusMatch[1]), b = req.body || {};
      if (!["Pending", "In Progress", "Resolved"].includes(b.status)) return json(res, 400, { error: "Invalid status." });
      const existing = await db(`complaint?select=status&complaint_id=eq.${id}`);
      if (!existing.length) return json(res, 404, { error: "Complaint not found" });
      const hist = await db(`status_history?select=seq_no&complaint_id=eq.${id}&order=seq_no.desc&limit=1`);
      const today = new Date().toISOString().slice(0, 10);
      const resolved = b.status === "Resolved" ? today : null;
      await db(`complaint?complaint_id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: b.status, resolved_at: resolved }) });
      await db("status_history", { method: "POST", body: JSON.stringify({
        complaint_id: id, seq_no: (hist[0]?.seq_no || 0) + 1,
        old_status: existing[0].status, new_status: b.status,
        changed_by: Number(b.admin_id || 10), changed_at: today, note: "Updated via Admin Panel"
      })});
      return json(res, 200, { complaint_id: id, status: b.status, resolved_at: resolved });
    }

    const deleteMatch = path.match(/^complaints\/(\d+)$/);
    if (method === "DELETE" && deleteMatch) {
      const rows = await db(`complaint?complaint_id=eq.${Number(deleteMatch[1])}`, { method: "DELETE" });
      return rows?.length ? json(res, 200, { deleted: Number(deleteMatch[1]) }) : json(res, 404, { error: "Not found" });
    }

    if (method === "GET" && path === "ra") {
      return json(res, 501, { error: "Relational Algebra live queries are being migrated to PostgreSQL-compatible queries. Other CivicFix API features are available." });
    }
    if (method === "POST" && path === "query") {
      return json(res, 501, { error: "The SQLite SQL console is disabled in the hosted version. Use Supabase SQL Editor for read-only SQL queries." });
    }
    return json(res, 404, { error: "Route not found" });
  } catch (error) {
    console.error("CivicFix API error:", error);
    return json(res, 500, { error: error.message || "Internal server error" });
  }
};
