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

// Parse once for both image substitution and byte-limited native delivery.
// Fence contents are opaque, including URLs and table-looking lines.
export function* markdownBlocks(text) {
  const lines=text.replace(/\r\n?/g,"\n").split("\n")
  let prose=[]
  function* flush(){
    if(prose.length){yield {type:"prose",lines:prose};prose=[]}
  }
  for(let i=0;i<lines.length;i++){
    const line=lines[i]
    const fence=line.match(/^ {0,3}(\x60{3,}|~{3,}|\$\$)(.*)$/)
    if(fence&&(fence[1]!=="$$"||!fence[2].trim())){
      yield* flush()
      const mark=fence[1],block=[line]
      const closing=mark==="$$"?/^\s*\$\$\s*$/: new RegExp("^ {0,3}"+mark[0]+"{"+mark.length+",}\\s*$")
      while(i+1<lines.length){
        block.push(lines[++i])
        if(closing.test(lines[i]))break
      }
      const closed=block.length>1&&closing.test(block.at(-1))
      const type=mark==="$$"?"math":/^mermaid(?:\s|$)/i.test(fence[2].trim())?"mermaid":"code"
      yield {type,lines:block,mark,closed}
    }else if(/^\s*\$\$.+\$\$\s*$/.test(line)){
      yield* flush()
      yield {type:"math",lines:[line],closed:true}
    }else if(line.includes("|")&&lines[i+1]?.includes("|")&&
      /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[i+1])){
      yield* flush()
      const block=[line,lines[++i]]
      while(lines[i+1]?.includes("|")&&!/^\s*(?:\x60{3,}|~{3,})/.test(lines[i+1]))block.push(lines[++i])
      yield {type:"table",lines:block}
    }else prose.push(line)
  }
  yield* flush()
}

const bytes=Buffer.byteLength
function splitBlock(block,limit){
  const {lines,type,mark,closed}=block
  const whole=lines.join("\n")
  if(bytes(whole)<=limit)return [whole]
  if(type==="table"){
    const head=lines.slice(0,2).join("\n")
    const room=limit-bytes(head)-1
    // A row wider than an entire message cannot be a valid standalone table.
    if(room<4||lines.slice(2).some(row=>bytes(row)>room))return chunks(whole,limit)
    const result=[]
    let current=head
    for(const row of lines.slice(2)){
      if(bytes(current)+1+bytes(row)>limit){result.push(current);current=head}
      current+="\n"+row
    }
    return [...result,current]
  }
  if(mark){
    const open=lines[0],close=closed?lines.at(-1):mark
    const room=limit-bytes(open)-bytes(close)-2
    if(room>=4){
      const body=lines.slice(1,closed?-1:undefined).join("\n")
      return chunks(body,room).map(s=>open+"\n"+s+(s.endsWith("\n")?"":"\n")+close)
    }
  }
  return chunks(whole,limit)
}
export function markdownChunks(text,limit=3000){
  if(bytes(text)<=limit)return text?[text]:[]
  const parts=[]
  let pending=""
  function flush(){
    if(pending.trim())parts.push(pending)
    pending=""
  }
  for(const block of markdownBlocks(text)){
    const pieces=splitBlock(block,limit)
    for(const [i,piece] of pieces.entries()){
      if(i||bytes(pending)+1+bytes(piece)>limit)flush()
      pending+= (pending?"\n":"")+piece
    }
  }
  flush()
  return parts
}
