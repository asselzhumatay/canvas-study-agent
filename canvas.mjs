#!/usr/bin/env node
// Canvas study agent: downloads new course material and keeps a to-do list of what to summarise or draft.
// It only ever READS from Canvas (GET requests). It never submits, posts or changes anything there.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { addLecture, markdownDocx, newNotesDocx } from "./word.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CONFIG = process.env.CANVAS_HELPER_CONFIG || path.join(HERE, "config.json")
if (!fs.existsSync(CONFIG)) { console.error("CONFIG: copy config.example.json to config.json and fill it in (see README)."); process.exit(1) }
const config = JSON.parse(fs.readFileSync(CONFIG, "utf8"))
if (config.timeZone) process.env.TZ = config.timeZone // show deadlines in campus time, wherever the laptop is
const STATE = path.join(path.dirname(CONFIG), "state.json")
const ROOT = path.resolve(path.dirname(CONFIG), config.coursesRoot)
const BASE = new URL(config.canvasUrl)
const NOW = process.env.CANVAS_HELPER_NOW ? new Date(process.env.CANVAS_HELPER_NOW) : new Date()
const DAY = 86_400_000
const MAX_BYTES = 200 * 1024 * 1024
const SKIP_MODULES = /attendance|canvas help|office hours/i
const DRAFT_SETTINGS = ["never", "if-allowed", "always"]

class Stop extends Error {}
const sha = (b) => createHash("sha256").update(b).digest("hex")

// ---------- saved state ----------
const state = fs.existsSync(STATE)
  ? JSON.parse(fs.readFileSync(STATE, "utf8"))
  : { files: {}, docs: {}, announcements: {}, links: {}, queue: [] }
function saveState() {
  fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(state, null, 2))
  fs.renameSync(`${STATE}.tmp`, STATE)
}

// ---------- Canvas (read only) ----------
let cachedToken
function token() {
  if (cachedToken) return cachedToken
  if (process.env.CANVAS_HELPER_TOKEN) return (cachedToken = process.env.CANVAS_HELPER_TOKEN)
  try {
    cachedToken = execFileSync("security", ["find-generic-password", "-s", "canvas-helper", "-w"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {}
  if (!cachedToken) throw new Stop("NO_TOKEN: no Canvas token is saved in the Mac Keychain yet (see README).")
  return cachedToken
}
async function request(url) {
  const u = new URL(url, BASE)
  // The token only ever goes to the configured Canvas site.
  const headers = u.origin === BASE.origin ? { Authorization: `Bearer ${token()}` } : {}
  for (let attempt = 1; ; attempt++) {
    let res
    try {
      res = await fetch(u, { method: "GET", headers, signal: AbortSignal.timeout(120_000) })
    } catch (e) {
      if (attempt < 3) { await new Promise((r) => setTimeout(r, 1000 * attempt)); continue }
      throw new Stop(`OFFLINE: could not reach ${u.host} (${e.message}).`)
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await new Promise((r) => setTimeout(r, 1500 * attempt)); continue
    }
    return res
  }
}
async function api(p, { optional = false } = {}) {
  const res = await request(p.startsWith("http") ? p : `/api/v1${p}`)
  if (res.ok) return { data: await res.json(), next: res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1] }
  const body = await res.text()
  if (res.status === 401 && /invalid access token|expired|user authori[sz]ation required/i.test(body))
    throw new Stop("BAD_TOKEN: Canvas rejected the token. It may have expired; create a new one.")
  if (optional) return { data: null, status: res.status }
  throw new Error(`Canvas answered ${res.status} for ${p.split("?")[0]}`)
}
async function all(p, opts) {
  const out = []
  let next = p + (p.includes("?") ? "&" : "?") + "per_page=100"
  while (next) {
    if (next.startsWith("http") && new URL(next).origin !== BASE.origin) break
    const r = await api(next, opts)
    if (!r.data) return null
    out.push(...r.data)
    next = r.next
  }
  return out
}

// ---------- names, folders, dates ----------
const clean = (s) => String(s).normalize("NFC").replace(/[/\\:*?"<>|\u0000-\u001f]+/g, "-").replace(/\s+/g, " ")
  .trim().replace(/^\.+/, "").replace(/[. ]+$/, "").slice(0, 120).trim() || "Untitled"
const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "")
const rel = (p) => path.relative(ROOT, p)
function inside(p) {
  const r = path.relative(ROOT, path.resolve(p))
  return r && !r.startsWith("..") && !path.isAbsolute(r)
}
function sessionFolder(courseDir, title) {
  const s = title.match(/\b(?:session|class|lecture)\s*#?\s*(\d{1,2})\b/i) || title.match(/^\s*L\s?(\d{1,2})\b/)
  const w = title.match(/\bweek\s*#?\s*(\d{1,2})\b/i)
  const label = s ? `L${+s[1]}` : w ? `Week ${+w[1]}` : null
  if (!label) return null
  // Reuse a folder the student already has, such as "L17 Fri".
  const have = fs.existsSync(courseDir)
    ? fs.readdirSync(courseDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : []
  return path.join(courseDir, have.find((n) => n === label) || have.find((n) => n.startsWith(`${label} `)) || label)
}
const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ")
function dateIn(title) {
  let m = title.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i)
  let mo, d
  if (m) { mo = MONTHS.indexOf(m[1].toLowerCase()); d = +m[2] }
  else if ((m = title.match(/\b(\d{1,2})\/(\d{1,2})\b/))) { mo = +m[1] - 1; d = +m[2] }
  if (!m || mo > 11 || d < 1 || d > 31) return null
  const y = NOW.getFullYear()
  const best = [y - 1, y, y + 1].map((yy) => new Date(yy, mo, d, 9))
    .sort((a, b) => Math.abs(a - NOW) - Math.abs(b - NOW))[0]
  return best.toISOString()
}
const when = (iso) => iso ? new Date(iso).toLocaleString("en-US",
  { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }) : null
const stamp = () => `${NOW.getFullYear()}-${String(NOW.getMonth() + 1).padStart(2, "0")}-${String(NOW.getDate()).padStart(2, "0")}`

// An assignment's own files (templates, instructions, problem sets) belong in its Assignments folder, not in L1, L2...
const GENERIC = new Set("template assignment prework work exercise problem class notes reading readings session case study instructions questions required optional graded from with your this that submission write".split(" "))
const words = (t) => new Set(t.toLowerCase().normalize("NFKD").replace(/pre-work/g, "prework").split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !GENERIC.has(w)))
function assignmentFor(name, assignments) {
  if (!/template|pre-?work|problem set|exercise|assignment|rubric|instructions/i.test(name)) return null
  const mine = words(name)
  const scored = assignments.map((a) => ({ a, n: [...words(a.name)].filter((w) => mine.has(w)).length })).filter((x) => x.n).sort((x, y) => y.n - x.n)
  return scored.length && scored[0].n > (scored[1]?.n ?? 0) ? scored[0].a : null
}
// "Due Jan 6 - Market Sizing Memo", or "L5 - ..." when Canvas gives no date.
function assignmentFolderName(name, due, lecture) {
  const short = name.replace(/[\s,(–-]*\bdue\s+(?:by\s+|on\s+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d|\d{1,2}\/\d).*$/i, "").trim() || name
  const lead = due ? `Due ${new Date(due).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : lecture
  return clean(lead ? `${lead} - ${short}` : short)
}
// Renames an assignment folder (first time, or when the deadline moves) and updates every record of it.
function renameFolder(from, to) {
  if (from === to || !fs.existsSync(from) || fs.existsSync(to)) return false
  if (fs.readdirSync(from).some((f) => f.startsWith("~$"))) return false // something in it is open in Word: next time
  fs.renameSync(from, to)
  const a = rel(from), b = rel(to)
  const fix = (p) => (p === a ? b : p?.startsWith(`${a}/`) ? b + p.slice(a.length) : p)
  for (const x of [...Object.values(state.files), ...Object.values(state.docs)]) x.path = fix(x.path)
  for (const q of state.queue) { q.folder = fix(q.folder); q.files = q.files.map(fix); if (q.output) q.output = fix(q.output) }
  return true
}
// An identical copy the student already has anywhere in the class folder.
function existingCopy(dir, bytes) {
  let h
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || e.name.startsWith(".") || e.name.startsWith("~$")) continue
    const p = path.join(e.parentPath, e.name)
    if (fs.statSync(p).size === bytes.length && sha(fs.readFileSync(p)) === (h ??= sha(bytes))) return p
  }
  return null
}

// Never overwrites: identical file is kept, a different one gets a new name.
function place(target, bytes) {
  const { dir, name, ext } = path.parse(target)
  fs.mkdirSync(dir, { recursive: true })
  for (let i = 0; ; i++) {
    const p = i === 0 ? target : path.join(dir, `${name} (updated ${stamp()}${i > 1 ? ` ${i}` : ""})${ext}`)
    try { fs.writeFileSync(p, bytes, { flag: "wx" }); return { path: p, existed: false } }
    catch (e) { if (e.code !== "EEXIST") throw e }
    const st = fs.statSync(p)
    if (st.isFile() && st.size === bytes.length && sha(fs.readFileSync(p)) === sha(bytes)) return { path: p, existed: true }
  }
}
function toText(html) {
  return String(html || "").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, h, t) => (/^https?:/.test(h) ? `${t} (${h})` : t))
    .replace(/<li\b[^>]*>/gi, "\n- ").replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim()
}
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
function docxBytes(html) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-helper-"))
  try {
    const a = path.join(tmp, "in.html"), b = path.join(tmp, "out.docx")
    const safe = html.replace(/<(script|style|iframe|object|embed)\b[\s\S]*?<\/\1>/gi, "").replace(/<(img|link|meta|base)\b[^>]*>/gi, "")
    fs.writeFileSync(a, `<html><head><meta charset="utf-8"><style>
body{font-family:Calibri,Helvetica;font-size:11pt} h1{font-size:18pt} h2{font-size:14pt} h3{font-size:12pt}
td,th{border:1px solid #999;padding:4px;vertical-align:top}</style></head><body>${safe}</body></html>`)
    execFileSync("/usr/bin/textutil", ["-noload", "-format", "html", "-inputencoding", "UTF-8", "-convert", "docx", "-output", b, a], { stdio: "pipe" })
    return fs.readFileSync(b)
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}
// Canvas pages and prompts, saved as Word files. Tracked by their text, since docx bytes differ every time.
function saveDoc(key, target, title, html) {
  const h = sha(html)
  if (state.docs[key]?.hash === h) return null
  const p = place(target, docxBytes(`<h1>${esc(title)}</h1>${html}`)).path
  state.docs[key] = { hash: h, path: rel(p) }
  return p
}

// ---------- sync ----------
const report = { courses: [], problems: [] }
async function resolveCourses() {
  const active = await all("/courses?enrollment_state=active&include[]=term")
  const usable = active.filter((c) => c.name)
  resolveCourses.active = usable
  return config.courses.map((c) => {
    if (!DRAFT_SETTINGS.includes(c.draftAssignments))
      throw new Stop(`CONFIG: draftAssignments for ${c.name} must be one of ${DRAFT_SETTINGS.join(", ")}.`)
    let hits = []
    if (c.canvasId) hits = usable.filter((x) => String(x.id) === String(c.canvasId))
    else for (const m of c.match) { // most specific first
      hits = usable.filter((x) => squash(`${x.name} ${x.course_code}`).includes(squash(m)))
      if (hits.length) break
    }
    return { cfg: c, hits: hits.map((x) => ({ id: x.id, name: x.name })) }
  })
}

async function syncCourse(cfg, course) {
  const dir = path.join(ROOT, clean(cfg.folder))
  const out = { course: cfg.name, newFiles: [], newAssignments: [], deadlineChanges: [], announcements: [], links: [], notes: [] }
  report.courses.push(out)
  const freshNow = new Set() // files that arrived in this run
  const cid = course.id

  async function getFile(id, folder) {
    const meta = (await api(`/courses/${cid}/files/${id}`, { optional: true })).data
    return meta ? getFileFrom(meta, folder) : (out.notes.push(`A linked file (${id}) is not available to you.`), null)
  }
  async function getFileFrom(f, folder) {
    const old = state.files[f.id]
    const version = `${f.updated_at || f.modified_at || ""}|${f.size}`
    if (old?.version === version) return old.skipped ? null : { path: path.join(ROOT, old.path), fresh: freshNow.has(f.id) }
    const name = clean(f.display_name || f.filename)
    if (f.locked_for_user || !f.url) { out.notes.push(`Locked for now: ${name}`); return null }
    if (/^(video|audio)\//.test(f["content-type"] || "") || f.size > MAX_BYTES) {
      out.links.push(`${name} (recording or very large file, not downloaded)`)
      state.files[f.id] = { version, path: rel(path.join(folder, name)), skipped: true }
      return null
    }
    const res = await request(f.url)
    if (!res.ok) { out.notes.push(`Could not download ${name} (${res.status}); will retry next time.`); return null }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (f.size && bytes.length !== f.size) { out.notes.push(`${name} arrived incomplete; will retry next time.`); return null }
    const copy = bytes.length ? existingCopy(dir, bytes) : null
    const saved = copy ? { path: copy, existed: true } : place(path.join(folder, name), bytes)
    state.files[f.id] = { version, path: rel(saved.path) }
    freshNow.add(f.id)
    if (!saved.existed) out.newFiles.push(rel(saved.path))
    return { path: saved.path, fresh: true }
  }
  async function linked(html, folder) {
    const got = []
    for (const id of new Set([...String(html || "").matchAll(/\/files\/(\d+)/g)].map((m) => m[1]))) {
      const r = await getFile(id, folder)
      if (r) got.push(r)
    }
    return got
  }
  // Queued straight away, so nothing is lost if a later step fails.
  const addReading = (folder, p, date, title) => enqueue({
    kind: "reading", key: `reading:${rel(folder)}`, course: cfg.name, title, date, folder: rel(folder), files: [rel(p)],
  })

  // Moves an untouched download next to its assignment; a file the student has changed or moved stays put.
  function keepWithAssignment(id, p, home) {
    let at = p
    const target = path.join(home.folder, path.basename(p))
    const size = +(state.files[id]?.version.split("|")[1] ?? -1)
    if (sessionFolder(dir, path.basename(path.dirname(p))) === path.dirname(p) && fs.existsSync(p) && !fs.existsSync(target) && fs.statSync(p).size === size) {
      fs.mkdirSync(home.folder, { recursive: true })
      fs.renameSync(p, target)
      state.files[id].path = rel(target)
      at = target
    }
    for (const q of state.queue) {
      if (q.kind === "reading") q.files = q.files.filter((f) => f !== rel(p))
      if (q.key === home.key && !q.files.includes(rel(at))) q.files.push(rel(at))
    }
  }

  // Syllabus
  const info = (await api(`/courses/${cid}?include[]=syllabus_body`, { optional: true })).data
  if (info?.syllabus_body && toText(info.syllabus_body)) {
    const p = saveDoc(`syllabus:${cid}`, path.join(dir, "Syllabus (from Canvas).docx"), `${cfg.name} syllabus`, info.syllabus_body)
    if (p) { out.newFiles.push(rel(p)); out.notes.push("New or changed syllabus: check whether the AI rule in config.json still fits.") }
    await linked(info.syllabus_body, dir)
  }

  // Modules are read first: they show which lecture an undated assignment belongs to.
  const modules = await Promise.all(((await all(`/courses/${cid}/modules`, { optional: true })) || [])
    .filter((m) => !SKIP_MODULES.test(m.name))
    .map(async (m) => ({ m, items: (await all(`/courses/${cid}/modules/${m.id}/items?include[]=content_details`, { optional: true })) || [] })))
  const lectureOf = new Map()
  for (const { m, items } of modules) for (const it of items) if (it.type === "Assignment") {
    const f = sessionFolder(dir, m.name) || sessionFolder(dir, it.title)
    if (f) lectureOf.set(it.content_id, path.basename(f).match(/^(?:L|Week )\d+/)[0])
  }

  // Assignments
  const known = []
  for (const a of (await all(`/courses/${cid}/assignments?include[]=submission&order_by=due_at`, { optional: true })) || []) {
    const key = `assignment:${a.id}`
    if (a.locked_for_user && !a.description) continue
    if ((config.ignoreAssignments || []).some((w) => a.name.toLowerCase().includes(w.toLowerCase()))) continue
    let folder = path.join(dir, "Assignments", assignmentFolderName(a.name, a.due_at, lectureOf.get(a.id)))
    if (state.docs[key]) {
      const current = path.join(ROOT, path.dirname(state.docs[key].path))
      if (current !== folder && !renameFolder(current, folder) && fs.existsSync(current)) folder = current
    }
    known.push({ name: a.name, folder, key })
    const before = state.docs[key]
    if (before && before.due !== (a.due_at || null))
      out.deadlineChanges.push(`${a.name}: now ${when(a.due_at) || "no due date"}`)
    const html = `<p><b>Due:</b> ${when(a.due_at) || "No due date"}<br><b>Points:</b> ${a.points_possible ?? "n/a"}</p>${a.description || "<p>(No description on Canvas.)</p>"}`
    // The due date is left out of the change check so a moved deadline does not trigger a new draft.
    const h = sha(`${a.name}\n${a.description || ""}`)
    const files = (await linked(a.description, folder)).filter(Boolean)
    if (before?.hash !== h) {
      const p = place(path.join(folder, `${clean(a.name)} - prompt.docx`), docxBytes(`<h1>${esc(a.name)}</h1>${html}`)).path
      state.docs[key] = { hash: h, path: rel(p) }
      const done = a.submission?.submitted_at || ["graded", "submitted"].includes(a.submission?.workflow_state)
      const past = a.due_at && new Date(a.due_at) < NOW
      out.newAssignments.push(`${a.name} (due ${when(a.due_at) || "no date"})${done ? " - already submitted" : ""}`)
      if (!done && !past) enqueue({
        kind: "assignment", key, course: cfg.name, title: a.name, date: a.due_at || null, folder: rel(folder),
        draftRule: cfg.draftAssignments, reason: cfg.why, prompt: toText(a.description), url: a.html_url,
        group: Boolean(a.group_category_id), files: [p, ...files.map((f) => f.path)].map(rel),
      })
    }
    state.docs[key].due = a.due_at || null
    const q = state.queue.find((x) => x.key === key && x.status === "todo")
    if (q) { q.date = a.due_at || null; if (a.submission?.submitted_at) q.status = "skipped" }
  }

  // Modules: readings, cases, pages
  for (const { m, items } of modules) {
    for (const it of items) {
      const folder = sessionFolder(dir, m.name) || sessionFolder(dir, it.title) || path.join(dir, clean(m.name))
      const date = dateIn(m.name) || dateIn(it.title)
      if (it.type === "File") {
        const home = assignmentFor(it.title, known)
        const r = await getFile(it.content_id, home ? home.folder : folder)
        if (r && home) keepWithAssignment(it.content_id, r.path, home)
        else if (r?.fresh) addReading(folder, r.path, date, m.name)
      } else if (it.type === "Page" && it.page_url) {
        const page = (await api(`/courses/${cid}/pages/${encodeURIComponent(it.page_url)}`, { optional: true })).data
        if (!page?.body) continue
        for (const r of await linked(page.body, folder)) if (r.fresh) addReading(folder, r.path, date, m.name)
        const p = toText(page.body) && saveDoc(`page:${cid}:${it.page_url}`, path.join(folder, `${clean(page.title)}.docx`), page.title, page.body)
        if (p) { out.newFiles.push(rel(p)); addReading(folder, p, date, m.name) }
        // Readings a page only links to (library, HBS, articles) can't be downloaded, so list them.
        for (const [, href, label] of page.body.matchAll(/<a\b[^>]*?href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
          const u = href.replace(/&amp;/g, "&"), title = toText(label).replace(/\s+/g, " ")
          if (!title || new URL(u, BASE).origin === BASE.origin) continue
          const q = state.queue.find((x) => x.key === `reading:${rel(folder)}` && x.status === "todo")
          if (q && !(q.links ||= []).some((l) => l.url === u)) q.links.push({ title, url: u })
          const k = `${cid}:${it.page_url}:${u}`
          if (!state.links[k]) { state.links[k] = u; out.links.push(`${path.basename(folder)}: ${title} ${u}`) }
        }
      } else if (["ExternalUrl", "ExternalTool"].includes(it.type)) {
        const k = `${cid}:${it.id}`, u = it.external_url || it.html_url
        if (state.links[k] !== u) { state.links[k] = u; out.links.push(`${path.basename(folder)}: ${it.title} ${u}`) }
      }
    }
  }

  // Anything else in the course's Files area (downloaded, not summarised)
  for (const f of (await all(`/courses/${cid}/files`, { optional: true })) || [])
    if (!state.files[f.id]) await getFileFrom(f, path.join(dir, "Other files"))

  // Announcements
  const since = new Date(NOW - 14 * DAY).toISOString()
  for (const n of (await all(`/announcements?context_codes[]=course_${cid}&start_date=${since}&end_date=${new Date(+NOW + DAY).toISOString()}`, { optional: true })) || [])
    if (!state.announcements[n.id]) {
      state.announcements[n.id] = 1
      out.announcements.push({ title: n.title, text: toText(n.message).slice(0, 1500) })
    }
  out.notes = [...new Set(out.notes)]
}
function enqueue(item) {
  const open = state.queue.find((q) => q.key === item.key && q.status === "todo")
  if (open) { Object.assign(open, item, { files: [...new Set([...open.files, ...item.files])] }); return }
  state.queue.push({ id: sha(item.key + NOW.toISOString()).slice(0, 8), status: "todo", ...item })
}

// What to work on now: soonest first, nothing already past, nothing too far ahead.
function next() {
  const startOfToday = new Date(NOW).setHours(0, 0, 0, 0)
  const todo = state.queue.filter((q) => q.status === "todo" && !(q.date && +new Date(q.date) < (q.kind === "reading" ? startOfToday : +NOW)))
  // Assignments get twice the lead time of readings.
  const ready = todo.filter((q) => q.date && +new Date(q.date) <= +NOW + config.daysAhead * DAY * (q.kind === "assignment" ? 2 : 1))
    .sort((a, b) => (a.date ? +new Date(a.date) : Infinity) - (b.date ? +new Date(b.date) : Infinity))
  return {
    coursesRoot: ROOT, now: ready.slice(0, config.maxPerRun).map((q) => ({ ...q, dateText: when(q.date) })),
    undated: todo.filter((q) => !q.date).map((q) => `${q.id} ${q.course}: ${q.title}`), // only on request
    waiting: todo.filter((q) => q.date && !ready.slice(0, config.maxPerRun).includes(q)).map((q) => `${q.course}: ${q.title}${q.date ? ` (${when(q.date)})` : ""}`),
  }
}

const notesPath = (n) => path.join(path.resolve(ROOT, n.folder), `${clean(n.course)} class notes.docx`)

// Prints a course file's text, with page or slide numbers. Uses only what macOS already has.
function fileText(file) {
  const big = { encoding: "utf8", maxBuffer: 2e8, stdio: ["ignore", "pipe", "ignore"] }
  const ext = path.extname(file).toLowerCase()
  if (ext === ".pdf") {
    const js = `ObjC.import("PDFKit"); function run(a) { const d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(a[0])); if (d.isNil()) return "[]"; const o = []; for (let i = 0; i < d.pageCount; i++) { const s = d.pageAtIndex(i).string; o.push(s.isNil() ? "" : ObjC.unwrap(s)) } return JSON.stringify(o) }`
    const pages = JSON.parse(execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", js, file], big))
    if (!pages.length) throw new Stop(`Could not open ${file}`)
    return pages.map((t, i) => `--- page ${i + 1} of ${pages.length} ---\n${t.trim() || "(no text on this page: a scan or picture)"}`).join("\n")
  }
  if (ext === ".pptx") {
    const slides = execFileSync("/usr/bin/unzip", ["-Z1", file], big).split("\n").filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => a.match(/\d+/)[0] - b.match(/\d+/)[0])
    return slides.map((n, i) => `--- slide ${i + 1} of ${slides.length} ---\n${toText(execFileSync("/usr/bin/unzip", ["-p", file, n], big).replace(/<\/a:p>/g, "\n"))}`).join("\n")
  }
  if ([".docx", ".doc", ".rtf", ".html", ".txt"].includes(ext)) return execFileSync("/usr/bin/textutil", ["-convert", "txt", "-stdout", file], big)
  throw new Stop(`Can't read ${ext || "this"} files here. Open it another way.`)
}

// ---------- weekly print list ----------
const NOT_A_READING = /syllabus|polic|norms|day sheet|problem set|exercise|assignment|formulas|(discussion|study|instructions &) questions|course overview|\bintroduction\.pdf$/i
function pageCounts(files) {
  if (!files.length) return {}
  const js = `ObjC.import("PDFKit"); function run(a) { const o = {}; for (const f of a) { const d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(f)); o[f] = d.isNil() ? 0 : Number(d.pageCount) } return JSON.stringify(o) }`
  return JSON.parse(execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", js, ...files], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))
}
// Readings and cases for one Monday-to-Sunday week: next week, or the week containing the given date.
function printList(day) {
  const set = { under: 30, optional: false, ...config.print }
  const monday = day ? new Date(`${day}T00:00:00`) : new Date(NOW)
  if (Number.isNaN(+monday)) throw new Stop("Usage: printlist [YYYY-MM-DD]")
  monday.setHours(0, 0, 0, 0)
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7) + (day ? 0 : 7))
  const end = new Date(monday); end.setDate(end.getDate() + 7)
  const files = [], leftOut = [], seen = new Set()
  const sessions = state.queue.filter((q) => q.kind === "reading" && q.date && new Date(q.date) >= monday && new Date(q.date) < end).sort((a, b) => a.date.localeCompare(b.date))
  for (const q of sessions) {
    const dir = path.join(ROOT, q.folder)
    if (seen.has(q.folder) || !fs.existsSync(dir)) continue
    seen.add(q.folder)
    for (const f of fs.readdirSync(dir).sort()) {
      if (!/\.pdf$/i.test(f) || NOT_A_READING.test(f)) continue
      files.push({ file: rel(path.join(dir, f)), course: q.course, class: new Date(q.date).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) })
    }
  }
  const pages = pageCounts(files.map((x) => path.join(ROOT, x.file)))
  const ready = files.filter((x) => {
    x.pages = pages[path.join(ROOT, x.file)]
    const why = !x.pages ? "could not be opened" : x.pages >= set.under ? `${x.pages} pages` : !set.optional && /optional/i.test(x.file) ? "optional" : state.printed?.[x.file] ? `sent to print ${state.printed[x.file]}` : ""
    if (why) leftOut.push(`${x.file}: ${why}`)
    return !why
  })
  return { week: `${monday.toDateString()} to ${new Date(end - 1).toDateString()}`, totalPages: ready.reduce((n, x) => n + x.pages, 0), files: ready, leftOut }
}

// ---------- to-do table ----------
// One "Lecture N prep" row per class, dated on the class day, plus one row per assignment or project deadline.
function todos() {
  const day = (iso) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` }
  const code = (course) => config.courses.find((c) => c.name === course)?.code || course
  const rows = new Map()
  for (const q of state.queue) {
    if (!q.date) continue
    const lecture = q.kind === "reading" && path.basename(q.folder).match(/^L(\d+)\b/)
    if (lecture) {
      const key = `${code(q.course)}-L${lecture[1]}`
      const dir = path.join(ROOT, q.folder)
      const pdfs = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.pdf$/i.test(f) && !/day sheet|\bintroduction\.pdf$|problem set|assignment/i.test(f)).sort() : []
      const name = (f) => f.replace(/\.pdf$/i, "").replace(/[-_ ]*(required|optional) reading$/i, "")
      const must = [...pdfs.filter((f) => !/optional/i.test(f)).map(name), ...(q.links || []).map((l) => `${l.title.replace(/^[\s“"]+|[\s”",]+$/g, "")} (web link)`)]
      const optional = pdfs.filter((f) => /optional/i.test(f)).map(name)
      const topic = q.title.replace(/^\s*session\s*\d+\s*/i, "").replace(/^[-|:\s]*(?:(?:mon|tues|wednes|thurs|fri)day,?\s*)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d+(?:,\s*\d{4})?\s*[-|:]?\s*/i, "").trim()
      rows.set(key, { key, task: `${code(q.course)} Lecture ${lecture[1]} prep`, due: day(q.date), class: code(q.course), type: "Prep", topic, read: must, optional })
    } else if (q.kind === "assignment" && q.status !== "skipped") {
      const short = q.title.replace(/^S\d+\s+/, "").replace(/\s*\bdue\s+(mon|tues|wednes|thurs|fri|satur|sun)day.*$/i, "").trim()
      rows.set(q.key, { key: q.key, task: `${code(q.course)} Assignment: ${short}`, due: day(q.date), time: new Date(q.date).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }), class: code(q.course), type: "Assignment", topic: "", read: [], optional: [] })
    }
  }
  // Classes and deadlines that are only in a syllabus. Anything Canvas also has wins.
  for (const x of config.syllabusDates || []) {
    const key = x.lecture ? `${x.class}-L${x.lecture}` : `syllabus:${x.class}:${squash(x.task)}`
    if (rows.has(key)) continue
    rows.set(key, { key, task: x.lecture ? `${x.class} Lecture ${x.lecture} prep` : `${x.class} ${x.type}: ${x.task}`, due: x.due, ...(x.time && { time: x.time }), class: x.class, type: x.lecture ? "Prep" : x.type, topic: x.note || "", read: [], optional: [] })
  }
  return [...rows.values()].sort((a, b) => a.due.localeCompare(b.due) || a.class.localeCompare(b.class) || a.type.localeCompare(b.type))
}

// What the Notion table doesn't have yet. `todosaved` records a row once it is really in Notion.
function todoChanges() {
  const saved = state.notion || {}
  const first = new Date(`${config.notion?.firstMonday}T12:00:00`)
  if (Number.isNaN(+first)) throw new Stop('CONFIG: set notion.firstMonday (YYYY-MM-DD) in config.json')
  const short = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" })
  const week = (due) => {
    const n = Math.floor(Math.round((new Date(`${due}T12:00:00`) - first) / 86_400_000) / 7)
    const from = new Date(first); from.setDate(from.getDate() + n * 7)
    const to = new Date(from); to.setDate(to.getDate() + 6)
    return `Week ${n + 1} (${short(from)}-${from.getMonth() === to.getMonth() ? to.getDate() : short(to)})`
  }
  const now = todos()
  const added = [], changed = []
  for (const r of now) {
    const old = saved[r.key]
    if (!old) { added.push({ ...r, week: week(r.due) }); continue }
    const fields = ["task", "due", "time", "topic", "read", "optional"].filter((f) => JSON.stringify(r[f] ?? "") !== JSON.stringify(old[f] ?? ""))
    if (fields.length) changed.push({ ...r, week: week(r.due), fields, before: Object.fromEntries(fields.map((f) => [f, old[f] ?? ""])) })
  }
  const keys = new Set(now.map((r) => r.key))
  return { added, changed, noLongerOnCanvas: Object.values(saved).filter((r) => !keys.has(r.key)).map((r) => ({ key: r.key, task: r.task, due: r.due })) }
}

// ---------- commands ----------
const [cmd, ...args] = process.argv.slice(2)
const print = (x) => console.log(JSON.stringify(x, null, 2))
const find = (id) => state.queue.find((q) => q.id === id) || (() => { throw new Stop(`No item ${id}.`) })()
try {
  const LOCK = path.join(path.dirname(CONFIG), "sync.lock")
  if (!["check", "next", "text", "printlist", "todos", "todochanges"].includes(cmd) && fs.existsSync(LOCK) && Date.now() - fs.statSync(LOCK).mtimeMs < 45 * 60_000)
    throw new Stop("BUSY: a Canvas download is already running. Try again in a few minutes.")
  if (cmd === "sync") { fs.writeFileSync(LOCK, String(process.pid)); process.on("exit", () => fs.rmSync(LOCK, { force: true })) }
  if (cmd === "check") {
    for (const { cfg, hits } of await resolveCourses())
      console.log(`${hits.length === 1 ? "OK  " : "FIX "} ${cfg.name}: ${hits.length ? hits.map((h) => `${h.name} [${h.id}]`).join("  |  ") : "no matching active Canvas course"}  (drafts: ${cfg.draftAssignments})`)
    console.log("\nAll active Canvas courses:")
    for (const c of resolveCourses.active) console.log(`  ${c.id}  ${c.name}`)
  } else if (cmd === "sync") {
    if (!fs.existsSync(ROOT)) throw new Stop(`CONFIG: folder not found: ${ROOT}`)
    // Classes are independent of each other, so they are checked at the same time.
    const results = await Promise.allSettled((await resolveCourses()).map(async ({ cfg, hits }) => {
      if (hits.length !== 1) {
        report.problems.push(`${cfg.name}: ${hits.length ? `matches ${hits.length} Canvas courses (${hits.map((h) => `${h.name} = ${h.id}`).join("; ")}); set canvasId in config.json` : "not on Canvas yet, or named differently"}`)
        return
      }
      if (!fs.existsSync(path.join(ROOT, clean(cfg.folder)))) {
        report.problems.push(`${cfg.name}: folder "${cfg.folder}" was not found, so it was skipped. If it was renamed, update "folder" in config.json`)
        return
      }
      try { await syncCourse(cfg, hits[0]) }
      catch (e) { if (e instanceof Stop) throw e; report.problems.push(`${cfg.name}: ${e.message}`) }
      finally { saveState() }
    }))
    const failed = results.find((x) => x.status === "rejected")
    if (failed) throw failed.reason
    print(report)
  } else if (cmd === "next") print(next())
  else if (cmd === "text") {
    if (!args[0] || !fs.existsSync(args[0])) throw new Stop("Usage: text FILE")
    console.log(fileText(path.resolve(args[0])))
  } else if (cmd === "todos") print(todos())
  else if (cmd === "todochanges") print(todoChanges())
  else if (cmd === "todosaved") {
    const rows = new Map(todos().map((r) => [r.key, r]))
    const keys = args[0] === "--all" ? [...rows.keys()] : args
    const unknown = keys.filter((k) => !rows.has(k))
    if (!keys.length || unknown.length) throw new Stop(`Usage: todosaved KEY... (keys as todochanges shows them)${unknown.length ? `. Unknown: ${unknown.join(", ")}` : ""}`)
    state.notion ||= {}
    for (const k of keys) state.notion[k] = rows.get(k)
    saveState(); console.log(`ok, ${keys.length} saved`)
  }
  else if (cmd === "printlist") print(printList(args[0]))
  else if (cmd === "printed") {
    if (!args.length || args.some((f) => !fs.existsSync(path.join(ROOT, f)))) throw new Stop("Usage: printed FILE... (paths exactly as printlist shows them)")
    state.printed ||= {}
    for (const f of args) state.printed[f] = stamp()
    saveState(); console.log("ok")
  } else if (cmd === "docx") {
    const [src, dest] = args
    if (!src || !dest || !/\.docx$/i.test(dest)) throw new Stop("Usage: docx INPUT.md OUTPUT.docx")
    if (!inside(dest)) throw new Stop(`Output must be inside ${ROOT}`)
    console.log(place(path.resolve(dest), markdownDocx(fs.readFileSync(src, "utf8"))).path)
  } else if (cmd === "note") {
    // note COURSE NUMBER YYYY-MM-DD "TOPIC" NOTES.md
    const [course, number, date, topic, src] = args
    const n = config.notes.find((x) => squash(x.course) === squash(course || ""))
    if (!n) throw new Stop(`Unknown class. Use one of: ${config.notes.map((x) => x.course).join(", ")}`)
    if (!/^[1-9]\d?$/.test(number || "") || !/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !src) throw new Stop('Usage: note COURSE NUMBER YYYY-MM-DD "TOPIC" NOTES.md')
    const day = new Date(`${date}T12:00:00`)
    if (Number.isNaN(+day)) throw new Stop(`Not a real date: ${date}`)
    const file = notesPath(n)
    if (!fs.existsSync(path.dirname(file))) throw new Stop(`Folder not found: ${path.dirname(file)}. If it was renamed, update config.json.`)
    // The first notes for a class create its document.
    if (!fs.existsSync(file)) fs.writeFileSync(file, newNotesDocx(`${n.course} class notes`, n.subtitle || ""), { flag: "wx" })
    const nice = (d) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })
    try {
      const r = addLecture(file, { number: +number, heading: `Lecture ${+number} – ${nice(day)}${topic ? `: ${topic}` : ""}`, markdown: fs.readFileSync(src, "utf8"), added: nice(NOW) }, path.join(path.dirname(CONFIG), "backups"))
      console.log(`${r.already ? `Lecture ${+number} was already there, so this was added at the end of it` : "Added"}: ${file}`)
    } catch (e) { throw new Stop(e.message) }
  } else if (cmd === "done") {
    const q = find(args[0])
    if (!args[1] || !inside(args[1]) || !fs.existsSync(args[1])) throw new Stop("Give the full path of the saved document.")
    Object.assign(q, { status: "done", output: rel(path.resolve(args[1])), finished: NOW.toISOString() }); saveState(); console.log("ok")
  } else if (cmd === "skip") {
    Object.assign(find(args[0]), { status: "skipped", note: args.slice(1).join(" ") }); saveState(); console.log("ok")
  } else console.log("Commands: check | sync | next | text FILE | todos | todochanges | todosaved KEY... | printlist [DATE] | printed FILE... | docx IN.md OUT.docx | note COURSE NUMBER DATE TOPIC NOTES.md | done ID FILE | skip ID REASON")
} catch (e) {
  if (!(e instanceof Stop)) throw e
  console.error(e.message)
  process.exitCode = 1
}
