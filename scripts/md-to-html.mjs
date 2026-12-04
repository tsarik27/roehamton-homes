// Minimal Markdown -> printable HTML for this project's docs (headings, paragraphs, lists,
// tables, bold, italics, inline code, code blocks, links, blockquotes, checkboxes).
// Usage: node scripts/md-to-html.mjs <input.md> <output.html> "<title>"
import fs from "node:fs";

const [, , input, output, title = "Document"] = process.argv;
const md = fs.readFileSync(input, "utf8").replace(/\r/g, "");
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const inline = (s) => esc(s)
  .replace(/`([^`]+)`/g, "<code>$1</code>")
  .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
  .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<i>$2</i>")
  .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>')
  .replace(/(^|[\s(])(https?:\/\/[^\s)<]+[^\s)<.,;:])/g, '$1<a href="$2">$2</a>');

const lines = md.split("\n");
const out = [];
let i = 0;
while (i < lines.length) {
  const l = lines[i];
  if (/^```/.test(l)) { const buf = []; i++; while (i < lines.length && !/^```/.test(lines[i])) buf.push(esc(lines[i++])); i++; out.push(`<pre>${buf.join("\n")}</pre>`); continue; }
  const h = l.match(/^(#{1,4})\s+(.*)$/);
  if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }
  if (/^---+\s*$/.test(l)) { out.push("<hr>"); i++; continue; }
  if (/^\|/.test(l)) {
    const rows = [];
    while (i < lines.length && /^\|/.test(lines[i])) rows.push(lines[i++]);
    const cells = (r) => r.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    const [head, , ...body] = rows;
    out.push(`<table><thead><tr>${cells(head).map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
    continue;
  }
  if (/^>\s?/.test(l)) { const buf = []; while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, "")); out.push(`<blockquote>${buf.map(inline).join("<br>")}</blockquote>`); continue; }
  if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
    const ordered = /^\s*\d+\./.test(l);
    const items = [];
    while (i < lines.length && (/^\s*([-*]|\d+\.)\s+/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
      const m = lines[i].match(/^(\s*)([-*]|\d+\.)\s+(.*)$/);
      if (m) items.push({ indent: m[1].length, text: m[3] }); else items[items.length - 1].text += " " + lines[i].trim();
      i++;
    }
    const render = (list, depth) => {
      const tag = ordered && depth === 0 ? "ol" : "ul";
      let html = `<${tag}>`;
      for (let k = 0; k < list.length; k++) {
        const it = list[k];
        const kids = [];
        while (k + 1 < list.length && list[k + 1].indent > it.indent) kids.push(list[++k]);
        const box = it.text.match(/^\[( |x)\]\s+(.*)$/);
        html += `<li>${box ? `<span class="box">${box[1] === "x" ? "&#9745;" : "&#9744;"}</span> ${inline(box[2])}` : inline(it.text)}${kids.length ? render(kids, depth + 1) : ""}</li>`;
      }
      return html + `</${tag}>`;
    };
    out.push(render(items, 0));
    continue;
  }
  if (!l.trim()) { i++; continue; }
  const buf = [];
  while (i < lines.length && lines[i].trim() && !/^(#|\||>|```|\s*([-*]|\d+\.)\s)/.test(lines[i])) buf.push(lines[i++]);
  out.push(`<p>${inline(buf.join(" "))}</p>`);
}

fs.writeFileSync(output, `<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
@page { size: A4; margin: 16mm 15mm; }
body { font-family: "Segoe UI", system-ui, sans-serif; color: #1d2420; font-size: 10pt; line-height: 1.5; }
h1 { color: #1f4d3a; font-size: 20pt; margin: 0 0 6mm; } h2 { color: #1f4d3a; font-size: 14pt; margin: 8mm 0 3mm; break-after: avoid; }
h3 { font-size: 11.5pt; margin: 5mm 0 2mm; break-after: avoid; } p { margin: 0 0 2.5mm; }
table { width: 100%; border-collapse: collapse; margin: 2mm 0 4mm; font-size: 8.8pt; } tr { break-inside: avoid; }
th, td { text-align: left; vertical-align: top; padding: 1.4mm 2mm; border-bottom: 0.3mm solid #d7ddd8; } th { background: #eef3ef; color: #1f4d3a; }
code { font-family: Consolas, monospace; font-size: 8.6pt; background: #f2f4f2; padding: 0 1mm; border-radius: 1mm; word-break: break-all; }
pre { background: #f2f4f2; padding: 3mm; font-size: 8.4pt; white-space: pre-wrap; }
blockquote { border-left: 1.2mm solid #c98a0c; background: #fbf5e8; margin: 3mm 0; padding: 2.5mm 4mm; }
li { margin-bottom: 1mm; } a { color: #34557a; word-break: break-all; } hr { border: 0; border-top: 0.3mm solid #d7ddd8; margin: 6mm 0; }
.box { font-size: 11pt; }
</style></head><body>${out.join("\n")}</body></html>`);
console.log(`Wrote ${output}`);
