// Runs the real commands against a fake Canvas. No account, token or network needed.
import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "canvas.mjs")
const TOKEN = "fake-token-for-tests"
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "study-agent-test-"))
const root = path.join(tmp, "Courses")
const fin = path.join(root, "Corporate Finance")
const seen = [] // every request: { host: "canvas" | "files", method, auth }
let canvas, files, base, filesBase

function pdf(pages, note) {
  const kids = Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(" ")
  const objs = ["<</Type/Catalog/Pages 2 0 R>>", `<</Type/Pages/Kids[${kids}]/Count ${pages}>>`,
    ...Array.from({ length: pages }, () => "<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>")]
  let out = `%PDF-1.4\n%${note}\n`
  const at = objs.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj${o}endobj\n`; return p })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, "0")} 00000 n \n`).join("")}`
  return Buffer.from(`${out}trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`)
}
const content = { 1: pdf(4, "case"), 2: pdf(2, "syllabus"), 3: pdf(40, "long"), 4: pdf(3, "optional") }
const names = { 1: "Harbor Coffee case.pdf", 2: "Course syllabus.pdf", 3: "Long chapter.pdf", 4: "Extra note - optional.pdf" }
const updated = { 1: "v1", 2: "v1", 3: "v1", 4: "v1" }
const assignment = { id: 77, name: "Market Sizing Memo", due_at: "2030-01-11T04:59:00Z", points_possible: 10, description: "<p>One page.</p>", html_url: "x" }
const meta = (id) => ({ id: +id, display_name: names[id], size: content[id].length, updated_at: updated[id], url: `${filesBase}/${id}`, "content-type": "application/pdf" })

function answer(url) {
  const p = url.pathname.replace("/api/v1", "")
  if (p === "/courses") return [{ id: 5, name: "Corporate Finance", course_code: "FIN101" }]
  if (p === "/courses/5") return { syllabus_body: "<p>Welcome</p>" }
  if (p === "/courses/5/modules") return [{ id: 9, name: "Session 1 - January 8: Valuation" }]
  if (p === "/courses/5/modules/9/items") return Object.keys(names).map((id) => ({ id: +id, type: "File", content_id: +id, title: names[id] }))
  if (p === "/courses/5/assignments") return [assignment]
  const f = p.match(/^\/courses\/5\/files\/(\d+)$/)
  if (f) return meta(f[1])
  return []
}
before(async () => {
  const listen = (s) => new Promise((ok) => s.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${s.address().port}`)))
  canvas = http.createServer((req, res) => {
    seen.push({ host: "canvas", method: req.method, auth: req.headers.authorization })
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); return res.end('{"errors":[{"message":"Invalid access token."}]}') }
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify(answer(new URL(req.url, base))))
  })
  files = http.createServer((req, res) => {
    seen.push({ host: "files", method: req.method, auth: req.headers.authorization })
    res.end(content[req.url.slice(1)])
  })
  base = await listen(canvas); filesBase = await listen(files)
  fs.mkdirSync(fin, { recursive: true })
  fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({
    canvasUrl: base, coursesRoot: "Courses", timeZone: "America/New_York", daysAhead: 14, maxPerRun: 5,
    notion: { firstMonday: "2030-01-07" },
    courses: [{ name: "Corporate Finance", code: "FIN", folder: "Corporate Finance", match: ["FIN101"], draftAssignments: "never", why: "test" }],
    notes: [{ course: "Corporate Finance", folder: "Corporate Finance" }],
    syllabusDates: [{ class: "FIN", type: "Project", task: "Valuation memo", due: "2030-01-17" }],
  }))
})
after(() => { canvas.close(); files.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

const run = (args, env = {}) => new Promise((ok) => execFile(process.execPath, [TOOL, ...args], {
  env: { ...process.env, CANVAS_HELPER_CONFIG: path.join(tmp, "config.json"), CANVAS_HELPER_TOKEN: TOKEN, CANVAS_HELPER_NOW: "2030-01-02T15:00:00Z", ...env },
}, (e, stdout, stderr) => ok({ code: e?.code ?? 0, stdout, stderr })))
const json = async (...args) => { const r = await run(args); assert.equal(r.code, 0, r.stderr); return JSON.parse(r.stdout) }
const has = (p) => fs.existsSync(path.join(fin, p))
const docText = (p) => execFileSync("/usr/bin/textutil", ["-convert", "txt", "-stdout", p], { encoding: "utf8" })

test("sync files readings by lecture and assignments by deadline", async () => {
  const r = await json("sync")
  assert.deepEqual(r.problems, [])
  assert.ok(has("L1/Harbor Coffee case.pdf"))
  assert.ok(has("Assignments/Due Jan 10 - Market Sizing Memo/Market Sizing Memo - prompt.docx"))
})

test("Canvas is only ever read, and the token never leaves it", () => {
  assert.ok(seen.some((x) => x.host === "files"))
  assert.deepEqual([...new Set(seen.map((x) => x.method))], ["GET"])
  assert.ok(seen.filter((x) => x.host === "files").every((x) => !x.auth))
})

test("a second sync downloads nothing", async () => {
  const [course] = (await json("sync")).courses
  assert.deepEqual([course.newFiles, course.newAssignments], [[], []])
})

test("the student's edited file is kept when Canvas has a newer one", async () => {
  const mine = path.join(fin, "L1/Harbor Coffee case.pdf")
  fs.writeFileSync(mine, "my annotated copy")
  content[1] = pdf(5, "case, revised"); updated[1] = "v2"
  await json("sync")
  assert.equal(fs.readFileSync(mine, "utf8"), "my annotated copy")
  assert.ok(has("L1/Harbor Coffee case (updated 2030-01-02).pdf"))
  fs.rmSync(mine)
})

test("the work list carries each class's AI rule", async () => {
  const { now } = await json("next")
  assert.equal(now.find((x) => x.kind === "assignment").draftRule, "never")
})

test("the print list leaves out syllabi, long files and optional readings", async () => {
  const r = await json("printlist")
  assert.deepEqual(r.files.map((x) => [path.basename(x.file), x.pages]), [["Harbor Coffee case (updated 2030-01-02).pdf", 5]])
  await run(["printed", r.files[0].file])
  assert.equal((await json("printlist")).files.length, 0)
})

test("to-dos are dated on the class day, and only changes are reported", async () => {
  const { added } = await json("todochanges")
  assert.deepEqual(added.map((x) => [x.task, x.due, x.week]), [
    ["FIN Lecture 1 prep", "2030-01-08", "Week 1 (Jan 7-13)"],
    ["FIN Assignment: Market Sizing Memo", "2030-01-10", "Week 1 (Jan 7-13)"],
    ["FIN Project: Valuation memo", "2030-01-17", "Week 2 (Jan 14-20)"],
  ])
  await run(["todosaved", ...added.map((x) => x.key)])
  assert.deepEqual(await json("todochanges"), { added: [], changed: [], noLongerOnCanvas: [] })
})

test("a moved deadline renames the folder and shows up as a change", async () => {
  assignment.due_at = "2030-01-15T04:59:00Z"
  const [course] = (await json("sync")).courses
  assert.match(course.deadlineChanges[0], /^Market Sizing Memo: now Mon, Jan 14, 11:59\sPM EST$/)
  assert.ok(has("Assignments/Due Jan 14 - Market Sizing Memo") && !has("Assignments/Due Jan 10 - Market Sizing Memo"))
  const { changed } = await json("todochanges")
  assert.deepEqual([changed.length, changed[0].fields, changed[0].before.due, changed[0].due], [1, ["due"], "2030-01-10", "2030-01-14"])
})

test("class notes stay in lecture order and keep what was there", async () => {
  const md = path.join(tmp, "n.md"), doc = path.join(fin, "Corporate Finance class notes.docx")
  for (const [n, text] of [["2", "Second lecture point"], ["1", "First lecture point"], ["2", "Late addition"]]) {
    fs.writeFileSync(md, `# Topic\n- ${text}\n`)
    assert.equal((await run(["note", "Corporate Finance", n, `2030-01-0${7 + +n}`, "Valuation", md])).code, 0)
  }
  const t = docText(doc), at = ["First lecture point", "Second lecture point", "Late addition"].map((x) => t.indexOf(x))
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2])
})

test("documents can't be written outside the course folders", async () => {
  const md = path.join(tmp, "n.md")
  const r = await run(["docx", md, path.join(tmp, "outside.docx")])
  assert.equal(r.code, 1)
  assert.ok(!fs.existsSync(path.join(tmp, "outside.docx")))
})

test("a rejected token gives a clear message", async () => {
  const r = await run(["sync"], { CANVAS_HELPER_TOKEN: "wrong" })
  assert.equal(r.code, 1)
  assert.match(r.stderr, /^BAD_TOKEN/)
})
