// Tiny, safe markdown renderer for the playbook (headings, tables, lists, checkboxes, bold, code, quotes).
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inline = (s) =>
  esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\b(PASSED|GREEN|DONE|FIXED)\b/g, '<span class="ok">$1</span>')
    .replace(/\b(FAILED|RED|OPEN)\b/g, '<span class="bad">$1</span>')
    .replace(/\b(IN-REVIEW|PLANNED)\b/g, '<span class="mid">$1</span>');

const splitRow = (l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

export function renderMd(md) {
  const lines = md.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = /^(#{1,4}) (.*)$/.exec(l))) {
      const n = m[1].length;
      const id = m[2].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      out.push(`<h${n} id="pb-${id}" data-testid="pb-h${n}">${inline(m[2])}</h${n}>`);
      i++;
    } else if (l.startsWith('>')) {
      out.push(`<blockquote>${inline(l.replace(/^>\s?/, ''))}</blockquote>`);
      i++;
    } else if (l.startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]);
      const head = splitRow(rows[0]);
      const body = rows.slice(2).map(splitRow);
      out.push(`<div class="tbl"><table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    } else if (/^- /.test(l)) {
      const items = [];
      while (i < lines.length && /^- /.test(lines[i])) items.push(lines[i++].slice(2));
      out.push('<ul>' + items.map((t) => {
        const c = /^\[( |x)\] (.*)$/.exec(t);
        return c ? `<li class="chk ${c[1] === 'x' ? 'on' : ''}"><span class="bx">${c[1] === 'x' ? '✔' : ''}</span>${inline(c[2])}</li>` : `<li>${inline(t)}</li>`;
      }).join('') + '</ul>');
    } else {
      out.push(`<p>${inline(l)}</p>`);
      i++;
    }
  }
  return out.join('\n');
}
