// IC Work Board API — runs as a Cloudflare Pages Function.
// Talks to Notion with the integration secret stored in Cloudflare (env.NOTION_TOKEN).
// Identity comes from Cloudflare Access (it sets Cf-Access-Authenticated-User-Email).

const NOTION = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";

// Login email -> name shown as "Owner" in Notion. Add new team members here.
const TEAM = {
  "mostafa.ibrahim@karmsolar.com": "7awy",
  "abdullah.hussein@karmsolar.com": "Abdullah",
  "jana.aly@karmsolar.com": "Jana",
};

const STATUSES = ["To Do", "In Progress", "Blocked", "Done"];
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
    owner: sel(p.Owner),
    due: p.Due && p.Due.date ? p.Due.date.start.slice(0, 10) : "",
    notes: text(p.Notes),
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
  if (b.owner !== undefined) {
    const o = String(b.owner || "").replace(/,/g, " ").trim().slice(0, 60);
    props.Owner = { select: o ? { name: o } : null };
  }
  if (b.due !== undefined) {
    if (b.due && !/^\d{4}-\d{2}-\d{2}$/.test(b.due)) throw Object.assign(new Error("Bad date"), { status: 400 });
    props.Due = { date: b.due ? { start: b.due } : null };
  }
  if (b.notes !== undefined) {
    props.Notes = { rich_text: b.notes ? [{ text: { content: String(b.notes).slice(0, 1900) } }] : [] };
  }
  if (b.projectId !== undefined) {
    props.Project = { relation: b.projectId ? [{ id: String(b.projectId) }] : [] };
  }
  return props;
}

export async function onRequest({ request, env, params }) {
  if (!env.NOTION_TOKEN || !env.TASKS_DS || !env.PROJECTS_DS) {
    return json({ error: "Server not set up: add NOTION_TOKEN, TASKS_DS and PROJECTS_DS in Cloudflare." }, 500);
  }
  const email = (request.headers.get("Cf-Access-Authenticated-User-Email") || "").toLowerCase();
  if (!email) return json({ error: "Login required" }, 401);
  if (!TEAM[email]) return json({ error: "This email is not on the team list" }, 403);
  const me = { email, name: TEAM[email] };

  const route = (params.route || []).join("/");
  const method = request.method;
  try {
    if (route === "data" && method === "GET") {
      const [t, p] = await Promise.all([queryAll(env, env.TASKS_DS), queryAll(env, env.PROJECTS_DS)]);
      return json({ me, team: Object.values(TEAM), tasks: t.map(toTask), projects: p.map(toProject), at: new Date().toISOString() });
    }
    if (route === "tasks" && method === "POST") {
      const b = await request.json();
      const props = toProps(b, true);
      if (!props.Status) props.Status = { status: { name: "To Do" } };
      const pg = await notion(env, "/pages", "POST", { parent: { type: "data_source_id", data_source_id: env.TASKS_DS }, properties: props });
      return json({ task: toTask(pg) }, 201);
    }
    const m = route.match(/^tasks\/([0-9a-f-]{32,36})$/i);
    if (m && method === "PATCH") {
      const b = await request.json();
      const pg = await notion(env, "/pages/" + m[1], "PATCH", { properties: toProps(b, false) });
      return json({ task: toTask(pg) });
    }
    const rs = route.match(/^tasks\/([0-9a-f-]{32,36})\/restore$/i);
    if (rs && method === "POST") {
      const pg = await notion(env, "/pages/" + rs[1], "PATCH", { in_trash: false });
      return json({ task: toTask(pg) });
    }
    if (m && method === "DELETE") {
      const pg = await notion(env, "/pages/" + m[1], "PATCH", { in_trash: true });
      return json({ ok: true, id: pg.id });
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    return json({ error: e.message || "Something went wrong" }, e.status && e.status < 500 ? e.status : 502);
  }
}
