function inline(s) {
  return s
    .split(/(\x60[^\x60]+\x60)/g)
    .map((part, i) =>
      i % 2
        ? part.slice(1, -1)
        : part
            .replace(
              /!?\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g,
              (_, label, url) =>
                label && label !== url ? label + " " + url : url,
            )
            .replace(/\*\*(.+?)\*\*/g, "$1")
            .replace(/~~(.+?)~~/g, "[已删除：$1]")
            .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, "$1$2"),
    )
    .join("");
}
const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((v) => inline(v.trim().replace(/\\\|/g, "|")));
export function format(body, title) {
  const lines = body.replace(/\r\n?/g, "\n").split("\n"),
    out = [];
  if (title) out.push("【" + inline(title) + "】");
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (line.trim() === fence) fence = "";
      else out.push(line);
      continue;
    }
    const code = line.match(/^\s*(\x60{3,}|~{3,})(.*)$/);
    if (code) {
      fence = code[1];
      out.push("【代码" + (code[2] ? " · " + code[2] : "") + "】");
      continue;
    }
    if (
      line.includes("|") &&
      lines[i + 1]?.includes("|") &&
      cells(lines[i + 1]).every((v) => /^:?-{3,}:?$/.test(v))
    ) {
      const keys = cells(line);
      i++;
      while (lines[i + 1]?.includes("|")) {
        out.push(
          cells(lines[++i])
            .map((v, j) => (keys[j] ? keys[j] + "：" + v : v))
            .join("  ·  "),
        );
      }
      continue;
    }
    out.push(
      inline(
        line
          .replace(/^#{1,6}\s+(.+)$/, "【$1】")
          .replace(
            /^(\s*)[-*+] \[([ xX])\] /,
            (_, pad, x) => pad + (x === " " ? "☐ " : "☑ "),
          )
          .replace(/^(\s*)[-*+] /, "$1• ")
          .replace(/^> ?/, "│ "),
      ),
    );
  }
  return out.join("\n").trimEnd();
}
export function chunks(text, limit = 3000) {
  if (limit < 4) throw RangeError("字符分段至少 4 字节");
  const parts = [];
  let s = "",
    size = 0;
  function flush() {
    if (s) parts.push(s);
    s = "";
    size = 0;
  }
  function add(t) {
    const n = Buffer.byteLength(t);
    if (size + n > limit) flush();
    if (n > limit) {
      for (const ch of t) add(ch);
    } else {
      s += t;
      size += n;
    }
  }
  for (const block of text.split(/(?<=\n\n)/)) {
    if (Buffer.byteLength(block) <= limit) {
      add(block);
      continue;
    }
    for (const line of block.split(/(?<=\n)/)) {
      if (Buffer.byteLength(line) <= limit) add(line);
      else
        for (const word of line.match(/https?:\/\/[^\s]+|[^\s]+|\s+/g) || [])
          add(word);
    }
  }
  flush();
  return parts;
}
