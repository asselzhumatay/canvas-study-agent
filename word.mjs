// Writes Word documents from simple Markdown, and adds lectures to a running notes document
// without touching anything already in it.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const esc = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&")
const run = (t, pr = "") => t ? `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ""}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>` : ""

function inline(s, base = "") {
  s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "$1 ($2)").replace(/`([^`]+)`/g, "$1")
  return s.split(/(\*\*[^*]+\*\*|(?<![\w*])\*[^*\s][^*]*\*(?![\w*])|(?<!\w)_[^_\s][^_]*_(?!\w))/).map((p) =>
    /^\*\*.+\*\*$/.test(p) ? run(p.slice(2, -2), base.includes("<w:b/>") ? base : `<w:b/>${base}`)
      : /^(\*[^*]+\*|_[^_]+_)$/.test(p) ? run(p.slice(1, -1), `${base}<w:i/>`) : run(p, base)).join("")
}
const para = (style, inner, extra = "") => `<w:p>${style || extra ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}${extra}</w:pPr>` : ""}${inner}</w:p>`

function table(rows) {
  const n = Math.max(...rows.map((r) => r.length)), w = Math.floor(9360 / n)
  const b = ["top", "left", "bottom", "right", "insideH", "insideV"].map((x) => `<w:${x} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`).join("")
  return `<w:tbl><w:tblPr><w:tblW w:w="9360" w:type="dxa"/><w:tblBorders>${b}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${`<w:gridCol w:w="${w}"/>`.repeat(n)}</w:tblGrid>${rows.map((r, i) =>
    `<w:tr>${i === 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${Array.from({ length: n }, (_, c) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${i === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="EDEDED"/>' : ""}</w:tcPr>${para("", inline(r[c] || "", i === 0 ? "<w:b/>" : ""), '<w:spacing w:before="40" w:after="40"/>')}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>${para("", "")}`
}
// shift: how many levels to push headings down (used inside a lecture, where Heading 1 is the lecture itself)
export function markdownToXml(md, shift = 0) {
  const out = []
  let text = [], rows = []
  const flush = () => {
    if (text.length) out.push(para("", inline(text.join(" "))))
    if (rows.length) out.push(table(rows))
    text = []; rows = []
  }
  for (const raw of md.replace(/\r/g, "").split("\n")) {
    const line = raw.replace(/\t/g, "    ")
    let m
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (text.length) flush()
      if (!/^\s*\|[\s:|-]+\|\s*$/.test(line)) rows.push(line.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim()))
      continue
    }
    if (rows.length) flush()
    if (!line.trim() || /^\s*(-{3,}|\*{3,})\s*$/.test(line)) flush()
    else if ((m = line.match(/^(#{1,6})\s+(.+)$/))) { flush(); out.push(para(`Heading${Math.min(3, m[1].length + shift)}`, inline(m[2].replace(/\*\*/g, "")))) }
    else if ((m = line.match(/^(\s*)[-*+]\s+(.+)$/))) { flush(); const l = Math.min(3, Math.floor(m[1].length / 2) + 1); out.push(para(`ListBullet${l > 1 ? l : ""}`, inline(m[2]))) }
    else if ((m = line.match(/^(\s*)(\d+[.)])\s+(.+)$/))) { flush(); out.push(para("", inline(`${m[2]} ${m[3]}`), '<w:ind w:left="360" w:hanging="360"/>')) }
    else if ((m = line.match(/^>\s?(.*)$/))) { flush(); out.push(para("", inline(m[1]), '<w:ind w:left="480"/>')) }
    else text.push(line.trim())
  }
  flush()
  return out.join("")
}

const style = (id, name, ppr, rpr, extra = "") => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/>${extra}<w:qFormat/><w:pPr>${ppr}</w:pPr><w:rPr>${rpr}</w:rPr></w:style>`
const heading = (n, sz, before) => style(`Heading${n}`, `heading ${n}`, `<w:keepNext/><w:spacing w:before="${before}" w:after="100"/><w:outlineLvl w:val="${n - 1}"/>`, `<w:b/><w:color w:val="1F3864"/><w:sz w:val="${sz}"/>`, '<w:next w:val="Normal"/>')
const bullet = (n) => style(`ListBullet${n > 1 ? n : ""}`, `List Bullet${n > 1 ? ` ${n}` : ""}`, `<w:numPr><w:ilvl w:val="${n - 1}"/><w:numId w:val="1"/></w:numPr><w:spacing w:after="60"/><w:ind w:left="${360 * n}" w:hanging="260"/>`, "")
const PARTS = {
  "[Content_Types].xml": `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`,
  "_rels/.rels": `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  "word/_rels/document.xml.rels": `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>`,
  "word/styles.xml": `${HEAD}<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/><w:sz w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${style("Title", "Title", '<w:spacing w:after="160"/>', '<w:b/><w:color w:val="1F3864"/><w:sz w:val="44"/>')}${heading(1, 32, 360)}${heading(2, 26, 240)}${heading(3, 23, 180)}${bullet(1)}${bullet(2)}${bullet(3)}${style("TOCHeading", "TOC Heading", '<w:spacing w:before="120" w:after="80"/>', '<w:b/><w:sz w:val="26"/>')}${style("TOC1", "toc 1", '<w:spacing w:after="40"/>', '<w:color w:val="1F4E9E"/>')}</w:styles>`,
  "word/numbering.xml": `${HEAD}<w:numbering ${NS}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${["•", "◦", "▪"].map((c, i) => `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="${c}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${360 * (i + 1)}" w:hanging="260"/></w:pPr></w:lvl>`).join("")}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
}
const SECT = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'

function withTemp(fn) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-helper-"))
  try { return fn(d) } finally { fs.rmSync(d, { recursive: true, force: true }) }
}
function build(bodyXml) {
  return withTemp((d) => {
    const parts = { ...PARTS, "word/document.xml": `${HEAD}<w:document ${NS}><w:body>${bodyXml}${SECT}</w:body></w:document>` }
    for (const [name, xml] of Object.entries(parts)) {
      fs.mkdirSync(path.dirname(path.join(d, name)), { recursive: true })
      fs.writeFileSync(path.join(d, name), xml)
    }
    execFileSync("/usr/bin/zip", ["-q", "-X", "out.docx", ...Object.keys(parts)], { cwd: d })
    return fs.readFileSync(path.join(d, "out.docx"))
  })
}
export function markdownDocx(md) {
  const m = md.match(/^\s*#\s+(.+)\n?/)
  return build((m ? para("Title", inline(m[1])) : "") + markdownToXml(m ? md.slice(m[0].length) : md, m ? -1 : 0).replace(/Heading0/g, "Heading1"))
}
export const newNotesDocx = (title, subtitle) => build(para("Title", run(title)) + para("", run(subtitle)) + para("TOCHeading", run("Table of Contents")))

// ---------- adding a lecture ----------
function headings(xml) {
  return [...xml.matchAll(/<w:pStyle w:val="Heading1"\s*\/>/g)].map((m) => {
    const start = Math.max(xml.lastIndexOf("<w:p>", m.index), xml.lastIndexOf("<w:p ", m.index))
    const end = xml.indexOf("</w:p>", m.index) + 6
    const p = xml.slice(start, end)
    const text = unesc([...p.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((t) => t[1]).join("")).trim()
    return { start, end, text, bookmark: p.match(/w:name="(lecture_[^"]+)"/)?.[1], number: +(text.match(/^(?:lecture|class|session|L)\s*(\d+)/i)?.[1] ?? NaN) }
  }).filter((h) => h.text)
}
function refreshContents(xml) {
  if (/<w:instrText[^>]*>[^<]*\bTOC\b/.test(xml)) return xml // the student put in Word's own table of contents: leave it
  const at = xml.match(/<w:pStyle w:val="TOCHeading"\s*\/>/)
  if (!at) return xml
  xml = xml.replace(/<w:p(?: [^>]*)?><w:pPr><w:pStyle w:val="TOC1"\s*\/>(?:(?!<\/w:p>)[\s\S])*<\/w:p>/g, "")
  const pos = xml.indexOf("</w:p>", xml.search(/<w:pStyle w:val="TOCHeading"\s*\/>/)) + 6
  const list = headings(xml).map((h) => para("TOC1", h.bookmark ? `<w:hyperlink w:anchor="${h.bookmark}" w:history="1">${run(h.text)}</w:hyperlink>` : run(h.text))).join("")
  return xml.slice(0, pos) + list + xml.slice(pos)
}
export function openInWord(file) {
  const base = path.basename(file)
  return fs.readdirSync(path.dirname(file)).some((f) => f.startsWith("~$") && (f.slice(2) === base || f.slice(2) === base.slice(2)))
}
const wordCount = (f) => execFileSync("/usr/bin/textutil", ["-convert", "txt", "-stdout", f], { encoding: "utf8", maxBuffer: 1e8 }).split(/\s+/).filter(Boolean).length

export function addLecture(file, { number, heading: title, markdown, added }, backupDir) {
  if (openInWord(file)) throw new Error(`"${path.basename(file)}" is open in Word. Close it, then try again.`)
  const original = fs.readFileSync(file)
  return withTemp((d) => {
    const work = path.join(d, "work.docx")
    fs.writeFileSync(work, original)
    let xml = execFileSync("/usr/bin/unzip", ["-p", work, "word/document.xml"], { encoding: "utf8", maxBuffer: 1e8 })
    const hs = headings(xml)
    const already = hs.some((h) => h.number === number)
    const later = hs.find((h) => h.number > number)
    const at = later ? later.start : xml.lastIndexOf("<w:sectPr") > 0 ? xml.lastIndexOf("<w:sectPr") : xml.lastIndexOf("</w:body>")
    const id = Math.max(0, ...[...xml.matchAll(/<w:bookmarkStart[^>]*w:id="(\d+)"/g)].map((m) => +m[1])) + 1
    const head = already ? para("Heading2", run(`More notes, added ${added}`))
      : para("Heading1", `<w:bookmarkStart w:id="${id}" w:name="lecture_${number}_${id}"/>${run(title)}<w:bookmarkEnd w:id="${id}"/>`, "<w:pageBreakBefore/>")
    xml = refreshContents(xml.slice(0, at) + head + markdownToXml(markdown, already ? 2 : 1).replace(/Heading1/g, "Heading2") + xml.slice(at))
    fs.mkdirSync(path.join(d, "word"))
    fs.writeFileSync(path.join(d, "word/document.xml"), xml)
    const before = wordCount(work)
    execFileSync("/usr/bin/zip", ["-q", "-X", work, "word/document.xml"], { cwd: d })
    execFileSync("/usr/bin/unzip", ["-tq", work], { stdio: "pipe" })
    if (wordCount(work) <= before) throw new Error("Safety check failed: the notes document was left as it was.")
    fs.mkdirSync(backupDir, { recursive: true })
    fs.writeFileSync(path.join(backupDir, `${path.basename(file, ".docx")} before lecture ${number} ${Date.now()}.docx`), original)
    fs.writeFileSync(`${file}.tmp`, fs.readFileSync(work))
    fs.renameSync(`${file}.tmp`, file)
    return { already }
  })
}
