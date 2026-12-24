// IC Work Board API — runs on Cloudflare (Workers or Pages Functions).
// Talks to Notion with the integration secret stored in Cloudflare (env.NOTION_TOKEN).
// Login: each team member has a password kept as a Cloudflare secret (see TEAM below).
// After login the browser gets a signed, HttpOnly session cookie valid for 30 days.

const NOTION = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";

// Team list. name = how they show as "Owner" in Notion.
// secret = the name of the Cloudflare secret that holds their password.
// admin: true = can edit every task, change owners, and see the Admin tab.
// To add someone: add a line here, then add their password secret in Cloudflare.
const TEAM = {
  "mostafa.ibrahim@karmsolar.com": { name: "Mostafa", secret: "PW_MOSTAFA", admin: true },
  "abdullah.hussein@karmsolar.com": { name: "Abdullah", secret: "PW_ABDULLAH" },
  "jana.aly@karmsolar.com": { name: "Jana", secret: "PW_JANA" },
};
const SESSION_DAYS = 30;

// Removed members live in the IC Team Notion database (Status = Removed).
// Read at most every 20 seconds; if Notion can't be reached, the last known list is used.
let removedCache = { at: 0, set: new Set(), rows: [] };
async function teamState(env, fresh) {
  if (!env.TEAM_DS) return removedCache;
  if (!fresh && Date.now() - removedCache.at < 20000) return removedCache;
  try {
    const rows = (await queryAll(env, env.TEAM_DS)).map((pg) => ({ id: pg.id, email: String(pg.properties.Email && pg.properties.Email.email || "").toLowerCase(), status: sel(pg.properties.Status) || "Active", seen: pg.properties["Seen until"] && pg.properties["Seen until"].date ? pg.properties["Seen until"].date.start : "" }));
    removedCache = { at: Date.now(), rows, set: new Set(rows.filter((r) => r.status === "Removed" && !(TEAM[r.email] && TEAM[r.email].admin)).map((r) => r.email)) };
  } catch (_) { /* keep the last known list */ }
  return removedCache;
}
const COOKIE = "icwb_session";

const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function hmac(env, data) {
  // The signing key is derived from the Notion secret, so there is one less secret to manage.
  // Changing NOTION_TOKEN signs everyone out, which is fine.
  const key = await crypto.subtle.importKey("raw", enc.encode("icwb-session:" + env.NOTION_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
async function makeSession(env, email) {
  const payload = b64u(enc.encode(JSON.stringify({ e: email, x: Date.now() + SESSION_DAYS * 864e5 })));
  return payload + "." + b64u(await hmac(env, payload));
}
async function readSession(env, request) {
  const m = (request.headers.get("Cookie") || "").match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([^;]+)"));
  if (!m) return null;
  const [payload, sig] = m[1].split(".");
  if (!payload || !sig) return null;
  try {
    if (!sameBytes(await hmac(env, payload), fromB64u(sig))) return null;
    const { e, x } = JSON.parse(new TextDecoder().decode(fromB64u(payload)));
    if (!TEAM[e] || Date.now() > x) return null;
    return e;
  } catch (_) {
    return null;
  }
}
const cookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

const STATUSES = ["To Do", "In Progress", "Blocked", "Done"];
const STAGES = ["Idea", "Prefeasibility", "Prototype / Bench Test", "Field Pilot", "Ongoing / Ops", "Done"];
const PRIORITIES = ["High", "Medium", "Low"];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function notion(env, path, method = "GET", body) {
  const r = await fetch(NOTION + path, {
    method,
    headers: {
      Authorization: "Bearer " + env.NOTION_TOKEN,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(data.message || "Notion error " + r.status);
    e.status = r.status;
    throw e;
  }
  return data;
}

async function queryAll(env, dataSourceId) {
  const out = [];
  let cursor;
  do {
    const body = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const r = await notion(env, `/data_sources/${dataSourceId}/query`, "POST", body);
    out.push(...r.results);
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  return out;
}

// Per-person progress (Skills trainings and readings with several owners), stored as "Mostafa=4, Abdullah=7".
function parsePersonal(s) {
  const o = {};
  String(s || "").split(",").forEach((part) => {
    const m = part.match(/^\s*([^=]+?)\s*=\s*(\d{1,2})\s*$/);
    if (m) o[m[1]] = Math.max(0, Math.min(10, +m[2]));
  });
  return o;
}
const fmtPersonal = (o) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(", ");
// Apply personal progress changes {name: 0-10}. Members change only their own; the admin can change anyone's.
// Returns Notion properties (Progress by person, Progress = average, and Status/Completed when it follows) or {error}.
function personalProps(before, changes, me) {
  const owners = before.owners || [];
  const map = { ...before.personal };
  // First personal update on a task that only had one shared value: start everyone from that value.
  if (!Object.keys(map).length && typeof before.progress === "number") owners.forEach((o) => { map[o] = before.progress; });
  for (const [name, v] of Object.entries(changes || {})) {
    if (!owners.includes(name)) return { error: `${name} isn't an owner of this task.` };
    if (!me.admin && name !== me.name) return { error: "You can only update your own progress." };
    if (!(Number.isInteger(v) && v >= 0 && v <= 10)) return { error: "Progress must be a whole number from 0 to 10" };
    map[name] = v;
  }
  const kept = {};
  owners.forEach((o) => { kept[o] = map[o] || 0; });
  const avg = Math.round(owners.reduce((a, o) => a + kept[o], 0) / Math.max(1, owners.length));
  const props = { "Progress by person": { rich_text: [{ text: { content: fmtPersonal(kept) } }] }, Progress: { number: avg } };
  const allDone = owners.length && owners.every((o) => kept[o] === 10);
  if (allDone && before.status !== "Done") { props.Status = { status: { name: "Done" } }; props.Completed = { date: { start: today() } }; }
  else if (avg > 0 && before.status === "To Do") props.Status = { status: { name: "In Progress" } };
  return { props, kept };
}
// Checklist: to-do blocks in the task's Notion page.
const toItem = (bl) => bl.type === "to_do" && bl.to_do ? { id: bl.id, text: (bl.to_do.rich_text || []).map((t) => t.plain_text).join(""), checked: !!bl.to_do.checked } : null;
async function listChecklist(env, pageId) {
  const out = [];
  let cursor;
  do {
    const r = await notion(env, `/blocks/${pageId}/children?page_size=100${cursor ? "&start_cursor=" + cursor : ""}`);
    out.push(...(r.results || []).map(toItem).filter(Boolean));
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  return out;
}
async function saveChecklistCount(env, pageId, items) {
  const sum = items.length ? `${items.filter((i) => i.checked).length}/${items.length}` : "";
  await notion(env, "/pages/" + pageId, "PATCH", { properties: { Checklist: { rich_text: sum ? [{ text: { content: sum } }] : [] } } });
  return sum;
}
// Today's date in Cairo, YYYY-MM-DD.
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
// Progress updates live in the task's Notion page body, one paragraph each:
// bold header "📝 Update · YYYY-MM-DD · Name · 40%" then the text on the next line.
const UPD = /^📝 Update · (\d{4}-\d{2}-\d{2}) · ([^·\n]+?)(?: · (\d{1,3})%)?\n([\s\S]*)$/;
function toUpdate(bl) {
  if (bl.type !== "paragraph" || !bl.paragraph) return null;
  const m = (bl.paragraph.rich_text || []).map((t) => t.plain_text).join("").match(UPD);
  return m ? { id: bl.id, date: m[1], who: m[2].trim(), pct: m[3] ? +m[3] : null, text: m[4].trim(), at: bl.created_time } : null;
}
const text = (p) => (p && (p.title || p.rich_text) || []).map((t) => t.plain_text).join("");
const sel = (p) => (p && (p.select || p.status) ? (p.select || p.status).name : "");

function toTask(pg) {
  const p = pg.properties || {};
  return {
    id: pg.id,
    url: pg.url,
    title: text(p.Task) || "Untitled",
    status: sel(p.Status) || "To Do",
    priority: sel(p.Priority),
    owners: p.Owner && p.Owner.multi_select ? p.Owner.multi_select.map((o) => o.name) : p.Owner && p.Owner.select ? [p.Owner.select.name] : [],
    due: p.Due && p.Due.date ? p.Due.date.start.slice(0, 10) : "",
    notes: text(p.Notes),
    repeat: sel(p.Repeat),
    progress: p.Progress && typeof p.Progress.number === "number" ? Math.max(0, Math.min(10, Math.round(p.Progress.number))) : null,
    personal: parsePersonal(text(p["Progress by person"])),
    checklist: text(p.Checklist),
    completed: p.Completed && p.Completed.date ? p.Completed.date.start.slice(0, 10) : "",
    lastUpdate: p["Last update"] && p["Last update"].date ? p["Last update"].date.start.slice(0, 10) : "",
    createdBy: text(p["Created by"]),
    projectId: p.Project && p.Project.relation && p.Project.relation[0] ? p.Project.relation[0].id : "",
    edited: pg.last_edited_time,
  };
}
function toProject(pg) {
  const p = pg.properties || {};
  return {
    id: pg.id,
    url: pg.url,
    name: text(p.Project) || "Untitled",
    stage: sel(p.Stage) || "Idea",
    area: sel(p.Area),
    nextStep: text(p["Next Step"]),
  };
}

// Turns a small JSON body from the page into Notion properties. Only known fields pass.
function toNews(pg) {
  const p = pg.properties || {};
  const link = p.Link && p.Link.url ? String(p.Link.url) : "";
  return {
    id: pg.id,
    headline: text(p.Headline) || "Untitled",
    section: sel(p.Section),
    summary: text(p.Summary),
    why: text(p["Why it matters"]),
    source: text(p.Source),
    link: /^https?:\/\//i.test(link) ? link : "",
    published: p.Published && p.Published.date ? p.Published.date.start.slice(0, 10) : "",
    region: sel(p.Region),
    added: pg.created_time,
  };
}

function toProjectProps(b, forCreate) {
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  const props = {};
  if (typeof b.name === "string") {
    const n = b.name.trim().slice(0, 200);
    if (!n) throw bad("Project name is required");
    props.Project = { title: [{ text: { content: n } }] };
  } else if (forCreate) throw bad("Project name is required");
  if (b.stage !== undefined) {
    if (!STAGES.includes(b.stage)) throw bad("Unknown stage");
    props.Stage = { status: { name: b.stage } };
  }
  if (b.area !== undefined) {
    const a = String(b.area || "").replace(/,/g, " ").trim().slice(0, 60);
    props.Area = { select: a ? { name: a } : null };
  }
  if (b.nextStep !== undefined) {
    props["Next Step"] = { rich_text: b.nextStep ? [{ text: { content: String(b.nextStep).slice(0, 1900) } }] : [] };
  }
  return props;
}

function nextDue(due, repeat) {
  const pad = (n) => String(n).padStart(2, "0");
  const base = /^\d{4}-\d{2}-\d{2}$/.test(due || "") ? due : new Date().toISOString().slice(0, 10);
  let [y, m, d] = base.split("-").map(Number);
  if (repeat === "Weekly") {
    const t = new Date(Date.UTC(y, m - 1, d + 7));
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }
  const lastOf = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate(); // mm is 1-based
  const wasLast = d === lastOf(y, m);
  m += 1; if (m > 12) { m = 1; y += 1; }
  const nd = wasLast ? lastOf(y, m) : Math.min(d, lastOf(y, m));
  return `${y}-${pad(m)}-${pad(nd)}`;
}

function toProps(b, forCreate) {
  const props = {};
  if (typeof b.title === "string") {
    const t = b.title.trim().slice(0, 300);
    if (!t) throw Object.assign(new Error("Task name is required"), { status: 400 });
    props.Task = { title: [{ text: { content: t } }] };
  } else if (forCreate) {
    throw Object.assign(new Error("Task name is required"), { status: 400 });
  }
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) throw Object.assign(new Error("Unknown status"), { status: 400 });
    props.Status = { status: { name: b.status } };
  }
  if (b.priority !== undefined) {
    if (b.priority && !PRIORITIES.includes(b.priority)) throw Object.assign(new Error("Unknown priority"), { status: 400 });
    props.Priority = { select: b.priority ? { name: b.priority } : null };
  }
  if (b.owners !== undefined) {
    if (!Array.isArray(b.owners)) throw Object.assign(new Error("Owners must be a list"), { status: 400 });
    const list = [...new Set(b.owners.map((o) => String(o || "").replace(/,/g, " ").trim().slice(0, 60)).filter(Boolean))].slice(0, 10);
    props.Owner = { multi_select: list.map((name) => ({ name })) };
  }
  if (b.due !== undefined) {
    if (b.due && !/^\d{4}-\d{2}-\d{2}$/.test(b.due)) throw Object.assign(new Error("Bad date"), { status: 400 });
    props.Due = { date: b.due ? { start: b.due } : null };
  }
  if (b.repeat !== undefined) {
    if (b.repeat && !["Weekly", "Monthly"].includes(b.repeat)) throw Object.assign(new Error("Unknown repeat"), { status: 400 });
    props.Repeat = { select: b.repeat ? { name: b.repeat } : null };
  }
  if (b.progress !== undefined) {
    if (b.progress !== null && !(Number.isInteger(b.progress) && b.progress >= 0 && b.progress <= 10)) throw Object.assign(new Error("Progress must be a whole number from 0 to 10"), { status: 400 });
    props.Progress = { number: b.progress };
  }
  if (b.notes !== undefined) {
    props.Notes = { rich_text: b.notes ? [{ text: { content: String(b.notes).slice(0, 1900) } }] : [] };
  }
  if (b.projectId !== undefined) {
    props.Project = { relation: b.projectId ? [{ id: String(b.projectId) }] : [] };
  }
  return props;
}

// Team quotes: one shared list, kept in the PREFS KV namespace.
// The key comes from the session email only. Not written to the Activity log.
async function quotes(env, request, email, method) {
  if (!env.PREFS) return json({ error: "Quotes can't be saved on the server yet." }, 501);
  // One shared list for the whole team, so everyone sees the same quote each day.
  const key = "quotes:team";
  try {
    if (method === "GET") {
      const raw = await env.PREFS.get(key);
      if (raw !== null && raw !== undefined) return json({ quotes: JSON.parse(raw) });
      // First time: start the team list from everyone's old personal lists, so nobody's quotes are lost.
      const merged = [], seen = new Set();
      try {
        const keys = await env.PREFS.list({ prefix: "quotes:" });
        for (const k of keys.keys || []) {
          if (k.name === key) continue;
          const l = JSON.parse((await env.PREFS.get(k.name)) || "[]");
          for (const q of Array.isArray(l) ? l : []) {
            const t = q && typeof q.text === "string" ? q.text.trim() : "";
            if (!t || seen.has(t.toLowerCase())) continue;
            seen.add(t.toLowerCase());
            merged.push({ id: typeof q.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(q.id) && !merged.some((m) => m.id === q.id) ? q.id : "q-m" + merged.length, text: t.slice(0, 500), author: typeof q.author === "string" && q.author.trim() ? q.author.trim().slice(0, 120) : null });
          }
        }
      } catch (_) { /* fall back to the starter quotes */ }
      if (merged.length) { await env.PREFS.put(key, JSON.stringify(merged)); return json({ quotes: merged }); }
      return json({ quotes: null }); // null = the team hasn't saved a list yet: the page shows the starter quotes
    }
    let b;
    try { b = await request.json(); } catch (_) { return json({ error: "Bad request" }, 400); }
    const bad = (msg) => json({ error: msg }, 400);
    if (!b || !Array.isArray(b.quotes)) return bad("Quotes must be a list");
    if (b.quotes.length > 200) return bad("At most 200 quotes");
    const list = [], ids = new Set();
    for (const q of b.quotes) {
      if (!q || typeof q !== "object") return bad("Bad quote");
      const id = q.id, t = typeof q.text === "string" ? q.text.trim() : "";
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(id) || ids.has(id)) return bad("Bad quote id");
      if (t.length < 1 || t.length > 500) return bad("Each quote needs 1 to 500 characters");
      let a = q.author === undefined || q.author === null ? null : q.author;
      if (a !== null && typeof a !== "string") return bad("Bad author");
      if (a !== null) { a = a.trim() || null; if (a && a.length > 120) return bad("Author is at most 120 characters"); }
      ids.add(id);
      list.push({ id, text: t, author: a });
    }
    await env.PREFS.put(key, JSON.stringify(list));
    return json({ quotes: list });
  } catch (e) {
    return json({ error: "Couldn't reach quote storage" }, 502);
  }
}

export async function onRequest({ request, env, params, waitUntil }) {
  if (!env.NOTION_TOKEN || !env.TASKS_DS || !env.PROJECTS_DS) {
    return json({ error: "Server not set up: add NOTION_TOKEN, TASKS_DS and PROJECTS_DS in Cloudflare." }, 500);
  }
  const route = (params.route || []).join("/");
  const method = request.method;

  // Writes must be JSON from our own page (blocks form posts from other sites).
  if (method !== "GET" && !(request.headers.get("Content-Type") || "").includes("application/json")) {
    return json({ error: "Bad request" }, 400);
  }

  if (route === "login" && method === "POST") {
    let b = {};
    try { b = await request.json(); } catch (_) {}
    const email = String(b.email || "").trim().toLowerCase();
    const given = enc.encode(String(b.password || ""));
    const member = TEAM[email];
    if (member && (await teamState(env)).set.has(email)) {
      await new Promise((r) => setTimeout(r, 800));
      return json({ error: "This account was removed from the board. Ask Mostafa." }, 403);
    }
    const stored = member && env[member.secret] ? enc.encode(env[member.secret]) : null;
    // Compare HMACs so the check takes the same time whatever was typed.
    const ok = stored && stored.length >= 8 && sameBytes(await hmac(env, "pw:" + new TextDecoder().decode(given)), await hmac(env, "pw:" + new TextDecoder().decode(stored)));
    if (!ok) {
      await new Promise((r) => setTimeout(r, 800));
      return json({ error: member && !stored ? "No password set for this email yet — ask the admin." : "Wrong email or password" }, 401);
    }
    const res = json({ me: { email, name: member.name } });
    res.headers.append("Set-Cookie", cookie(await makeSession(env, email), SESSION_DAYS * 86400));
    return res;
  }
  if (route === "logout" && method === "POST") {
    const res = json({ ok: true });
    res.headers.append("Set-Cookie", cookie("", 0));
    return res;
  }

  const email = await readSession(env, request);
  if (!email) return json({ error: "Login required" }, 401);
  const ts = await teamState(env);
  if (ts.set.has(email)) {
    const res = json({ error: "This account was removed from the board. Ask Mostafa." }, 401);
    res.headers.append("Set-Cookie", cookie("", 0));
    return res;
  }
  if (route === "quotes" && (method === "GET" || method === "PUT")) return quotes(env, request, email, method);
  const me = { email, name: TEAM[email].name, admin: !!TEAM[email].admin };
  const later = (p) => { const q = Promise.resolve(p).catch(() => {}); if (waitUntil) waitUntil(q); return q; };
  const log = (kind, item, action, details, ref) => env.ACTIVITY_DS ? later(notion(env, "/pages", "POST", {
    parent: { type: "data_source_id", data_source_id: env.ACTIVITY_DS },
    properties: {
      Action: { title: [{ text: { content: String(action).slice(0, 200) } }] },
      Who: { select: { name: me.name } },
      Kind: { select: { name: kind } },
      Item: { rich_text: [{ text: { content: String(item || "").slice(0, 300) } }] },
      Details: { rich_text: details ? [{ text: { content: String(details).slice(0, 1900) } }] : [] },
      ...(ref ? { Ref: { rich_text: [{ text: { content: String(ref).slice(0, 100) } }] } } : {}),
    },
  })) : null;
  // Everyone can edit every task and change its owners (as before the admin role).
  const canEdit = () => true;
  const deny = (msg) => json({ error: msg }, 403);
  const LABEL = { title: "name", status: "status", priority: "priority", owners: "owners", due: "due", notes: "notes", projectId: "project", repeat: "repeat", progress: "progress" };
  const diff = (before, b) => Object.keys(b).filter((k) => LABEL[k]).map((k) => {
    const pc = (v) => (typeof v === "number" ? v * 10 + "%" : "");
    const a = k === "owners" ? (before.owners || []).join(", ") : k === "progress" ? pc(before.progress) : before[k] || "";
    const z = k === "owners" ? (b.owners || []).join(", ") : k === "progress" ? pc(b.progress) : b[k] || "";
    if (a === z) return null;
    return k === "notes" || k === "projectId" ? `${LABEL[k]} changed` : `${LABEL[k]}: ${a || "—"} → ${z || "—"}`;
  }).filter(Boolean).join("; ");

  try {
    if (route === "data" && method === "GET") {
      const [t, p] = await Promise.all([queryAll(env, env.TASKS_DS), queryAll(env, env.PROJECTS_DS)]);
      const tasks = t.map(toTask).map((x) => ({ ...x, canEdit: canEdit(x) }));
      const members = Object.entries(TEAM).map(([e, m]) => ({ name: m.name, email: e, admin: !!m.admin, removed: ts.set.has(e) }));
      return json({ me, team: members.filter((m) => !m.removed).map((m) => m.name), members: me.admin ? members : undefined, tasks, projects: p.map(toProject), at: new Date().toISOString() });
    }
    const tm = route.match(/^team\/([^/]+)\/(remove|restore)$/);
    if (tm && method === "POST") {
      if (!me.admin) return deny("Only the admin can add or remove team members.");
      const target = decodeURIComponent(tm[1]).toLowerCase();
      const member = TEAM[target];
      if (!member) return json({ error: "Not a team member" }, 404);
      if (member.admin) return json({ error: "The admin can't be removed." }, 400);
      if (!env.TEAM_DS) return json({ error: "Server not set up: add TEAM_DS in Cloudflare." }, 500);
      const status = tm[2] === "remove" ? "Removed" : "Active";
      const props = { Status: { select: { name: status } }, "Changed by": { rich_text: [{ text: { content: `${me.name}, ${new Date().toISOString().slice(0, 10)}` } }] } };
      const row = (await teamState(env, true)).rows.find((r) => r.email === target);
      if (row) await notion(env, "/pages/" + row.id, "PATCH", { properties: props });
      else await notion(env, "/pages", "POST", { parent: { type: "data_source_id", data_source_id: env.TEAM_DS }, properties: { ...props, Name: { title: [{ text: { content: member.name } }] }, Email: { email: target } } });
      await teamState(env, true);
      log(status === "Removed" ? "Member removed" : "Member restored", member.name, status === "Removed" ? `Removed ${member.name} from the board` : `Restored ${member.name}`, status === "Removed" ? "Can't sign in; their tasks stay as they are" : "Can sign in again");
      return json({ ok: true, email: target, removed: status === "Removed" });
    }
    if (route === "news" && method === "GET") {
      if (!env.NEWS_DS) return json({ news: [] });
      // Today's stories plus the last 30 days, which the page keeps behind an "Old news" button.
      const since = new Date(Date.now() - 30 * 864e5).toISOString();
      const out = [];
      let cursor;
      do {
        const body = { page_size: 100, filter: { timestamp: "created_time", created_time: { on_or_after: since } }, sorts: [{ timestamp: "created_time", direction: "descending" }] };
        if (cursor) body.start_cursor = cursor;
        const r = await notion(env, `/data_sources/${env.NEWS_DS}/query`, "POST", body);
        out.push(...r.results);
        cursor = r.has_more && out.length < 400 ? r.next_cursor : null;
      } while (cursor);
      return json({ news: out.map(toNews) });
    }
    // In-board notifications: updates other people posted on tasks (last 14 days).
    if (route === "notifications" && method === "GET") {
      if (!env.ACTIVITY_DS) return json({ items: [], seenUntil: "" });
      const since = new Date(Date.now() - 14 * 864e5).toISOString();
      const [r, ts] = await Promise.all([
        notion(env, `/data_sources/${env.ACTIVITY_DS}/query`, "POST", {
          page_size: 60,
          filter: { and: [{ property: "Kind", select: { equals: "Task update" } }, { timestamp: "created_time", created_time: { on_or_after: since } }] },
          sorts: [{ timestamp: "created_time", direction: "descending" }],
        }),
        teamState(env, true),
      ]);
      const row = ts.rows.find((x) => x.email === email);
      const items = r.results
        .map((pg) => ({ id: pg.id, who: sel(pg.properties.Who), title: text(pg.properties.Item), action: text(pg.properties.Action), text: text(pg.properties.Details), ref: text(pg.properties.Ref), when: pg.created_time }))
        .filter((x) => x.who !== me.name)
        .slice(0, 40)
        .map((x) => ({ ...x, pct: (x.action.match(/ · (\d{1,3})%$/) || [])[1] ? +x.action.match(/ · (\d{1,3})%$/)[1] : null }));
      return json({ items, seenUntil: row ? row.seen : "" });
    }
    if (route === "notifications/seen" && method === "POST") {
      const ts = await teamState(env, true);
      const row = ts.rows.find((x) => x.email === email);
      const now = new Date().toISOString();
      if (row) await notion(env, "/pages/" + row.id, "PATCH", { properties: { "Seen until": { date: { start: now } } } });
      else if (env.TEAM_DS) await notion(env, "/pages", "POST", { parent: { type: "data_source_id", data_source_id: env.TEAM_DS }, properties: { Name: { title: [{ text: { content: me.name } }] }, Email: { email }, Status: { select: { name: "Active" } }, "Seen until": { date: { start: now } } } });
      await teamState(env, true);
      return json({ seenUntil: now });
    }
    if (route === "activity" && method === "GET") {
      if (!me.admin) return deny("Only the admin can see the activity log");
      if (!env.ACTIVITY_DS) return json({ activity: [] });
      const since = new Date(Date.now() - 30 * 864e5).toISOString();
      const r = await notion(env, `/data_sources/${env.ACTIVITY_DS}/query`, "POST", {
        page_size: 100,
        filter: { timestamp: "created_time", created_time: { on_or_after: since } },
        sorts: [{ timestamp: "created_time", direction: "descending" }],
      });
      const activity = r.results.map((pg) => ({ id: pg.id, action: text(pg.properties.Action), who: sel(pg.properties.Who), kind: sel(pg.properties.Kind), item: text(pg.properties.Item), details: text(pg.properties.Details), when: pg.created_time }));
      return json({ activity });
    }
    if (route === "tasks" && method === "POST") {
      const b = await request.json();
      const props = toProps(b, true);
      if (!props.Status) props.Status = { status: { name: "To Do" } };
      props["Created by"] = { rich_text: [{ text: { content: me.name } }] };
      if (b.status === "Done") { props.Completed = { date: { start: today() } }; props.Progress = { number: 10 }; }
      const pg = await notion(env, "/pages", "POST", { parent: { type: "data_source_id", data_source_id: env.TASKS_DS }, properties: props });
      const task = toTask(pg);
      log("Task added", task.title, `Added “${task.title}”`, `owners: ${task.owners.join(", ") || "—"}; due: ${task.due || "—"}`);
      return json({ task: { ...task, canEdit: true } }, 201);
    }
    const m = route.match(/^tasks\/([0-9a-f-]{32,36})$/i);
    if (m && method === "PATCH") {
      const b = await request.json();
      const before = toTask(await notion(env, "/pages/" + m[1]));
      if (!canEdit(before)) return deny("You can only edit tasks you own or created. Ask Mostafa.");
      // Progress is set by the task's owners (or the admin); a task with no owner is open to everyone.
      const reopening = before.status === "Done" && b.status !== undefined && b.status !== "Done";
      if (!reopening && b.progress !== undefined && b.progress !== before.progress && !me.admin && before.owners.length && !before.owners.includes(me.name)) return deny("Only the task's owners can update its progress.");
      const pp = toProps(b, false);
      let personalNote = "";
      if (b.personal && typeof b.personal === "object") {
        const r = personalProps(before, b.personal, me);
        if (r.error) return json({ error: r.error }, r.error.startsWith("You can only") ? 403 : 400);
        Object.assign(pp, r.props);
        personalNote = Object.keys(b.personal).map((n) => `${n}: ${(before.personal[n] || 0) * 10}% → ${r.kept[n] * 10}%`).join("; ");
      }
      if (b.status !== undefined && b.status !== before.status) {
        pp.Completed = { date: b.status === "Done" ? { start: today() } : null };
        // Done means 100%. Reopening a 100% task drops it to 90% so it doesn't look finished.
        if (b.status === "Done") pp.Progress = { number: 10 };
        else if (before.status === "Done" && b.progress === undefined && (before.progress === null || before.progress >= 10)) pp.Progress = { number: 9 };
        // A reopened task that still has progress is in progress, not "To Do".
        const left = pp.Progress ? pp.Progress.number : before.progress;
        if (before.status === "Done" && b.status === "To Do" && left > 0) pp.Status = { status: { name: "In Progress" } };
      }
      const pg = await notion(env, "/pages/" + m[1], "PATCH", { properties: pp });
      const task = toTask(pg);
      const d = diff(before, b);
      if (personalNote) log("Task edited", task.title, `Progress on “${task.title}”`, personalNote, task.id);
      if (d) log("Task edited", task.title, b.status && b.status !== before.status ? `Moved “${task.title}” to ${b.status}` : `Edited “${task.title}”`, d);
      // A repeating task marked Done gets its next copy, with the next due date.
      let next = null;
      if (b.status === "Done" && before.status !== "Done" && task.repeat) {
        const nd = nextDue(task.due, task.repeat);
        const copy = { title: task.title, status: "To Do", priority: task.priority || "", owners: task.owners, due: nd, notes: task.notes, projectId: task.projectId, repeat: task.repeat };
        const props = toProps(copy, true);
        props["Created by"] = { rich_text: [{ text: { content: task.createdBy || me.name } }] };
        const np = await notion(env, "/pages", "POST", { parent: { type: "data_source_id", data_source_id: env.TASKS_DS }, properties: props });
        next = toTask(np);
        next.canEdit = canEdit(next);
        log("Task added", next.title, `Next “${next.title}” created (repeats ${task.repeat.toLowerCase()})`, `due: ${nd}`);
      }
      return json({ task: { ...task, canEdit: canEdit(task) }, next });
    }
    if (m && method === "DELETE") {
      const before = toTask(await notion(env, "/pages/" + m[1]));
      if (!canEdit(before)) return deny("You can only delete tasks you own or created.");
      const pg = await notion(env, "/pages/" + m[1], "PATCH", { in_trash: true });
      log("Task deleted", before.title, `Deleted “${before.title}”`, "In Notion's trash for 30 days");
      return json({ ok: true, id: pg.id });
    }
    const cm = route.match(/^tasks\/([0-9a-f-]{32,36})\/checklist(?:\/([0-9a-f-]{32,36}))?$/i);
    if (cm) {
      const pageId = cm[1], itemId = cm[2];
      const task = toTask(await notion(env, "/pages/" + pageId));
      if (method === "GET" && !itemId) return json({ items: await listChecklist(env, pageId) });
      if (method === "POST" && !itemId) {
        const b = await request.json();
        const lines = String(b.text || "").split(/\n/).map((x) => x.trim()).filter(Boolean).slice(0, 30).map((x) => x.slice(0, 300));
        if (!lines.length) return json({ error: "Write the item first." }, 400);
        await notion(env, `/blocks/${pageId}/children`, "PATCH", { children: lines.map((x) => ({ object: "block", type: "to_do", to_do: { rich_text: [{ type: "text", text: { content: x } }], checked: false } })) });
        const items = await listChecklist(env, pageId);
        const sum = await saveChecklistCount(env, pageId, items);
        log("Task edited", task.title, `Checklist on “${task.title}”`, "added: " + lines.join(", "), pageId);
        return json({ items, checklist: sum }, 201);
      }
      if (itemId) {
        // The item must belong to this task.
        const bl = await notion(env, "/blocks/" + itemId);
        const parent = bl.parent && (bl.parent.page_id || bl.parent.block_id);
        if (!parent || parent.replace(/-/g, "") !== pageId.replace(/-/g, "") || bl.type !== "to_do") return json({ error: "Not an item of this task" }, 404);
        if (method === "PATCH") {
          const b = await request.json();
          const upd = { to_do: {} };
          if (b.checked !== undefined) upd.to_do.checked = !!b.checked;
          if (b.text !== undefined) { const t = String(b.text).trim().slice(0, 300); if (!t) return json({ error: "Item can't be empty" }, 400); upd.to_do.rich_text = [{ type: "text", text: { content: t } }]; }
          await notion(env, "/blocks/" + itemId, "PATCH", upd);
        } else if (method === "DELETE") {
          await notion(env, "/blocks/" + itemId, "DELETE");
        } else return json({ error: "Not found" }, 404);
        const items = await listChecklist(env, pageId);
        const sum = await saveChecklistCount(env, pageId, items);
        return json({ items, checklist: sum });
      }
    }
    const um = route.match(/^tasks\/([0-9a-f-]{32,36})\/updates$/i);
    if (um && method === "GET") {
      const r = await notion(env, `/blocks/${um[1]}/children?page_size=100`);
      const updates = (r.results || []).map(toUpdate).filter(Boolean).reverse();
      return json({ updates });
    }
    if (um && method === "POST") {
      const b = await request.json();
      const t = String(b.text || "").trim().slice(0, 1800);
      if (!t) return json({ error: "Write what changed first." }, 400);
      const before = toTask(await notion(env, "/pages/" + um[1]));
      const canProg = me.admin || !before.owners.length || before.owners.includes(me.name);
      let progress = null;
      if (b.progress !== undefined && b.progress !== null && b.progress !== before.progress) {
        if (!(Number.isInteger(b.progress) && b.progress >= 0 && b.progress <= 10)) return json({ error: "Progress must be a whole number from 0 to 10" }, 400);
        if (!canProg) return deny("Only the task's owners can update its progress.");
        progress = b.progress;
      }
      let personal = null;
      if (b.myProgress !== undefined && b.myProgress !== null) {
        const r = personalProps(before, { [me.name]: b.myProgress }, me);
        if (r.error) return json({ error: r.error }, 400);
        personal = r;
      }
      const shown = personal ? personal.kept[me.name] : progress !== null ? progress : before.status === "Done" ? 10 : before.progress;
      const day = today();
      const head = `📝 Update · ${day} · ${me.name}${typeof shown === "number" ? ` · ${shown * 10}%` : ""}`;
      const res = await notion(env, `/blocks/${um[1]}/children`, "PATCH", {
        children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: head }, annotations: { bold: true } }, { type: "text", text: { content: "\n" + t } }] } }],
      });
      const props = { "Last update": { date: { start: day } }, ...(personal ? personal.props : {}) };
      if (progress !== null) {
        props.Progress = { number: progress };
        if (progress > 0 && before.status === "To Do") props.Status = { status: { name: "In Progress" } };
      }
      const pg = await notion(env, "/pages/" + um[1], "PATCH", { properties: props });
      const task = toTask(pg);
      log("Task update", task.title, `Update on “${task.title}”` + (typeof shown === "number" ? ` · ${shown * 10}%` : ""), t.slice(0, 1800), task.id);
      const added = (res.results || []).map(toUpdate).filter(Boolean)[0] || { date: day, who: me.name, pct: typeof shown === "number" ? shown * 10 : null, text: t };
      return json({ update: added, task: { ...task, canEdit: true } });
    }
    const rs = route.match(/^tasks\/([0-9a-f-]{32,36})\/restore$/i);
    if (rs && method === "POST") {
      const pg = await notion(env, "/pages/" + rs[1], "PATCH", { in_trash: false });
      const task = toTask(pg);
      log("Task restored", task.title, `Restored “${task.title}”`, "");
      return json({ task: { ...task, canEdit: canEdit(task) } });
    }
    if (route === "projects" && method === "POST") {
      const b = await request.json();
      const props = toProjectProps(b, true);
      if (!props.Stage) props.Stage = { status: { name: "Idea" } };
      const pg = await notion(env, "/pages", "POST", { parent: { type: "data_source_id", data_source_id: env.PROJECTS_DS }, properties: props });
      const project = toProject(pg);
      log("Project added", project.name, `Added project “${project.name}”`, `stage: ${project.stage}; area: ${project.area || "—"}`);
      return json({ project }, 201);
    }
    const pm = route.match(/^projects\/([0-9a-f-]{32,36})(\/restore)?$/i);
    if (pm && !pm[2] && method === "PATCH") {
      const b = await request.json();
      const before = toProject(await notion(env, "/pages/" + pm[1]));
      const pg = await notion(env, "/pages/" + pm[1], "PATCH", { properties: toProjectProps(b, false) });
      const project = toProject(pg);
      const d = ["name", "stage", "area", "nextStep"].filter((k) => b[k] !== undefined && (before[k] || "") !== (b[k] || "")).map((k) => k === "nextStep" ? "next step changed" : `${k}: ${before[k] || "—"} → ${b[k] || "—"}`).join("; ");
      if (d) log("Project edited", project.name, `Edited project “${project.name}”`, d);
      return json({ project });
    }
    if (pm && !pm[2] && method === "DELETE") {
      const before = toProject(await notion(env, "/pages/" + pm[1]));
      await notion(env, "/pages/" + pm[1], "PATCH", { in_trash: true });
      log("Project deleted", before.name, `Deleted project “${before.name}”`, "In Notion's trash for 30 days");
      return json({ ok: true });
    }
    if (pm && pm[2] && method === "POST") {
      const pg = await notion(env, "/pages/" + pm[1], "PATCH", { in_trash: false });
      const project = toProject(pg);
      log("Project restored", project.name, `Restored project “${project.name}”`, "");
      return json({ project });
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    return json({ error: e.message || "Something went wrong" }, e.status && e.status < 500 ? e.status : 502);
  }
}
