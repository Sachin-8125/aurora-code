const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function inline(src: string): string {
  const codes: string[] = [];

  // Stash inline code spans so their content is never re-processed.
  let s = src.replace(/`([^`]+)`/g, (_, c: string) => {
    codes.push(`<code>${esc(c)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });

  s = esc(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");

  // Fix: escape link text to prevent XSS via crafted markdown links.
  s = s.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_, text: string, url: string) =>
      `<a href="#" data-url="${url}">${esc(text)}</a>`,
  );

  return s.replace(/\u0000(\d+)\u0000/g, (_, n: string) => codes[Number(n)]);
}

function codeBlock(lang: string, code: string): string {
  return (
    `<div class="code"><div class="code-head"><span class="lang">${esc(lang)}</span>` +
    `<span class="code-actions"><button class="link-btn" data-act="copy-code">Copy</button>` +
    `<button class="link-btn" data-act="insert-code">Insert</button></span></div>` +
    `<pre><code>${esc(code)}</code></pre></div>`
  );
}

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());

function table(head: string[], rows: string[][]): string {
  const th = head.map((c) => `<th>${inline(c)}</th>`).join("");
  const tr = rows
    .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
    .join("");
  return (
    `<div class="table-wrap"><table><thead><tr>${th}</tr></thead>` +
    `<tbody>${tr}</tbody></table></div>`
  );
}

export function renderMarkdown(src: string): string {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | null = null;
  let quote: string[] = [];

  const flush = (): void => {
    if (para.length) {
      out.push(`<p>${inline(para.join(" "))}</p>`);
      para = [];
    }
    if (list) {
      out.push(
        `<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`,
      );
      list = null;
    }
    if (quote.length) {
      out.push(`<blockquote>${inline(quote.join(" "))}</blockquote>`);
      quote = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Fenced code blocks (``` or ~~~).
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line);
    if (fence) {
      flush();
      const closer = new RegExp(
        `^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`,
      );
      const body: string[] = [];
      i++;
      // An unclosed fence is normal while an answer is still streaming.
      while (i < lines.length && !closer.test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      out.push(codeBlock(fence[2], body.join("\n")));
      continue;
    }

    // Tables: detected by a separator row immediately after the header row.
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      TABLE_SEP.test(lines[i + 1])
    ) {
      flush();
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(cells(lines[i]));
        i++;
      }
      i--;
      out.push(table(head, rows));
      continue;
    }

    // Blank line — flush any open block.
    if (!line.trim()) {
      flush();
      continue;
    }

    // ATX headings (#, ##, … ######).
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      // Fix: use heading[1].length directly (was incorrectly offset by +2).
      const level = Math.min(heading[1].length, 6);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }

    // Horizontal rules.
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flush();
      out.push("<hr>");
      continue;
    }

    // Unordered and ordered list items.
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet ?? ordered) {
      const tag = bullet ? "ul" : "ol";
      if (para.length || quote.length || (list && list.tag !== tag)) flush();
      if (!list) list = { tag, items: [] };
      list.items.push((bullet ?? ordered)![1]);
      continue;
    }

    // Continuation line for a list item (indented by 2+ spaces).
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }

    // Blockquotes.
    const q = /^>\s?(.*)$/.exec(line);
    if (q) {
      if (para.length || list) flush();
      quote.push(q[1]);
      continue;
    }

    // Plain paragraph text.
    if (list || quote.length) flush();
    para.push(line.trim());
  }

  flush();
  return out.join("");
}
