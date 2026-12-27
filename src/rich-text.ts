/**
 * Browser-side display of agent text: a small Markdown subset, links, and local times.
 * The result sits in a `white-space: pre-wrap` block, so line breaks stay as text.
 * Keep this function self-contained so the page can inline it.
 */
export function renderRich(
  value: unknown,
  escapeText: (value: unknown) => string,
  escapeAttr: (value: unknown) => string,
): string {
  const pad = (n: number) => (n < 10 ? "0" : "") + n;
  const localTime = (iso: string) => {
    const time = Date.parse(iso);
    if (!Number.isFinite(time)) return iso;
    const date = new Date(time);
    return (date.getMonth() + 1) + "月" + date.getDate() + "日 " + pad(date.getHours()) + ":" + pad(date.getMinutes());
  };
  const link = (url: string, label: string) =>
    '<a href="' + escapeAttr(url) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
  const inline = (line: string): string => {
    // Parse a whole bold span before tokenizing inline code inside it.
    // Keep code literals and links outside such spans opaque.
    const pieces: string[] = [];
    const pattern = /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'）)\]，。；]+)|(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(<(\/[^<>\n]+)>\)|(<br\s*\/?\s*>)/gi;
    let last = 0;
    for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
      pieces.push(emphasis(escapeText(line.slice(last, match.index))));
      if (match[1] !== undefined) pieces.push("<code>" + escapeText(match[1]) + "</code>");
      else if (match[3]) pieces.push(link(match[3], emphasis(escapeText(match[2]))));
      else if (match[4]) pieces.push(link(match[4], escapeText(match[4])));
      else if (match[6]) pieces.push("<strong>" + inline(match[6]) + "</strong>");
      else if (match[8]) pieces.push('<code title="' + escapeAttr(match[8]) + '">' + escapeText(match[7]!) + '</code>');
      else if (match[9]) pieces.push("<br>");
      else pieces.push(escapeText(localTime(match[5]!)));
      last = match.index + match[0].length;
    }
    pieces.push(emphasis(escapeText(line.slice(last))));
    return pieces.join("");
  };
  const emphasis = (html: string) => html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  const text = String(value ?? "").replace(/\r\n/g, "\n");
  const out: string[] = [];
  let fence: string[] | null = null;
  const lines = text.split("\n");
  const cells = (line: string) => {
    const result: string[] = [];
    let cell = "";
    // Keep inline code intact and consume escapes before treating a pipe as a divider.
    for (const [token] of line.trim().slice(1, -1).matchAll(/`[^`]+`|\\.|[^`\\|]+|./g)) {
      if (token === "|") {
        result.push(cell.trim());
        cell = "";
      } else {
        cell += token.replace(/\\\|/g, "|");
      }
    }
    result.push(cell.trim());
    return result;
  };
  const tableRule = (line: string) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!fence && /^\s*\|.+\|\s*$/.test(line) && tableRule(lines[index + 1] ?? "")) {
      const head = cells(line);
      const body: string[][] = [];
      index += 1;
      while (index + 1 < lines.length && /^\s*\|.+\|\s*$/.test(lines[index + 1]!)) {
        index += 1;
        body.push(cells(lines[index]!));
      }
      const row = (items: string[], tag: string) => "<tr>" + items.map((item) => "<" + tag + ">" + inline(item) + "</" + tag + ">").join("") + "</tr>";
      out.push('<div class="md-table-wrap"><button class="quiet md-copy" data-act="copy-table" type="button">复制</button><table class="md-table"><thead>' + row(head, "th") + "</thead><tbody>" + body.map((item) => row(item, "td")).join("") + "</tbody></table></div>");
      continue;
    }
    if (/^\s{0,3}```/.test(line)) {
      if (fence) {
        out.push('<div class="md-code-wrap"><button class="quiet md-copy" data-act="copy-code" type="button">复制</button><pre class="md-code"><code>' + escapeText(fence.join("\n")) + "</code></pre></div>");
        fence = null;
      } else {
        fence = [];
      }
      continue;
    }
    if (fence) {
      fence.push(line);
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      out.push('<strong class="md-heading">' + inline(heading[1]!) + "</strong>");
      continue;
    }
    if (/^\s*【[^】]+】\s*$/.test(line)) {
      out.push('<strong class="md-heading">' + inline(line.trim()) + "</strong>");
      continue;
    }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) {
      out.push('<span class="md-quote">' + inline(quote[1]!) + "</span>");
      continue;
    }
    if (/^\s{0,3}(?:-{3,}|\*{3,})\s*$/.test(line)) {
      out.push('<span class="md-rule"></span>');
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      out.push(bullet[1] + "• " + inline(bullet[2]!));
      continue;
    }
    out.push(inline(line));
  }
  if (fence) out.push('<div class="md-code-wrap"><button class="quiet md-copy" data-act="copy-code" type="button">复制</button><pre class="md-code"><code>' + escapeText(fence.join("\n")) + "</code></pre></div>");
  // A block element already ends its line in a pre-wrap container.
  return out.map((part, i) => part + (i === out.length - 1 || /<\/(?:pre|table|div)>$/.test(part) ? "" : "\n")).join("");
}
