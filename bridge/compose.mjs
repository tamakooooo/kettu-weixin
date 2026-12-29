import { chromiumOptions } from "./platform.mjs";
import { get } from "node:https";
import { lookup } from "node:dns/promises";
import ip from "ipaddr.js";
import { fileURLToPath } from "node:url";
import { read, imageType } from "./weixin.mjs";
import { chunks, format, markdownBlocks, markdownChunks } from "./format.mjs";

export async function remote(src, hosts) {
  const url = new URL(src);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !hosts.includes(url.hostname) ||
    ip.isValid(url.hostname)
  )
    throw Error("图片域名未授权");
  const { address, family } = await lookup(url.hostname, { family: 4 });
  if (ip.parse(address).range() !== "unicast") throw Error("仅允许公网图片");
  const response = await new Promise((resolve, reject) => {
    get(
      url,
      {
        agent: false,
        signal: AbortSignal.timeout(6000),
        family,
        lookup: (_, opts, cb) => cb(null, address, family),
      },
      resolve,
    ).on("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw Error("图片不可用");
  }
  const bytes = await read(response),
    ext = imageType(bytes);
  if (!ext) throw Error("未识别图片");
  return { bytes, name: "image." + ext, kind: "image" };
}
async function launch(){
  const {chromium}=await import("playwright-core")
  return chromium.launch(chromiumOptions())
}

// Share the process for one reply only. Each block still has an isolated page.
export function renderer(start=launch){
 let browser
 return {
  render(type,source){return renderBlock(type,source,()=>browser??=start())},
  async close(){if(browser)await browser.then(b=>b.close()).catch(()=>{})}
 }
}

export async function render(type,source){
 const session=renderer()
 try{return await session.render(type,source)}finally{await session.close()}
}

async function renderBlock(type, source, open) {
  if (
    source.length > 5000 ||
    (type === "mermaid" && /%%\{|^\s*---|^\s*click\s/im.test(source))
  )
    throw Error("不支持的图形");
  const browser=await open();
  const page = await browser.newPage({
      offline: true,
      javaScriptEnabled: true,
      viewport: { width: 960, height: 700 },
      deviceScaleFactor: 1.5,
    });
  const timer=setTimeout(()=>page.close().catch(()=>{}),9000)
  try{
    await page.route("**/*", (route) => route.abort());
    await page.setContent(
      "<!doctype html><style>body{margin:0;background:white;font:21px/1.6 system-ui;color:#19332c}main{padding:32px;width:896px;overflow-wrap:anywhere}table{border-collapse:collapse;width:100%}td,th{border:1px solid #bad8cb;padding:12px;text-align:left}th{background:#def5eb}</style><main></main>",
    );
    const path = (name) =>
      fileURLToPath(new URL("./node_modules/" + name, import.meta.url));
    if (type === "mermaid")
      await page.addScriptTag({ path: path("mermaid/dist/mermaid.min.js") });
    if (type === "math") {
      await page.addScriptTag({ path: path("katex/dist/katex.min.js") });
      const { readFileSync } = await import("node:fs");
      const css = readFileSync(
        path("katex/dist/katex.min.css"),
        "utf8",
      ).replace(
        /url\(fonts\/([^)]+\.woff2)\)/g,
        (_, f) =>
          "url(data:font/woff2;base64," +
          readFileSync(path("katex/dist/fonts/" + f)).toString("base64") +
          ")",
      );
      await page.addStyleTag({ content: css });
    }
    await page.evaluate(
      async ({ type, source }) => {
        const main = document.querySelector("main");
        if (type === "mermaid") {
          mermaid.initialize({
            securityLevel: "strict",
            startOnLoad: false,
            maxEdges: 100,
            flowchart: { htmlLabels: false },
          });
          main.innerHTML = (await mermaid.render("diagram", source)).svg;
        } else if (type === "math")
          katex.render(source, main, {
            displayMode: true,
            trust: false,
            maxSize: 10,
            maxExpand: 300,
          });
        else {
          const table = main.appendChild(document.createElement("table"));
          source
            .trim()
            .split("\n")
            .forEach((line, i) => {
              if (i === 1) return;
              const tr = table.insertRow();
              for (const s of line
                .trim()
                .replace(/^\||\|$/g, "")
                .split(/(?<!\\)\|/))
                tr.appendChild(
                  document.createElement(i ? "td" : "th"),
                ).textContent = s.trim();
            });
        }
        if (type === "math") {
          main.style.width = "max-content";
          main.style.fontSize = "28px";
          main.style.padding = "16px 32px";
        }
        if (type === "mermaid") {
          const svg = main.querySelector("svg");
          if (!svg) throw Error("图形为空");
          main.style.width =
            Math.ceil(svg.getBoundingClientRect().width) + "px";
        }
        await document.fonts.ready;
        if (main.scrollHeight > 4000 || main.scrollWidth > 960)
          throw Error("图形超宽");
      },
      { type, source },
    );
    return {
      kind: "image",
      name: type + ".png",
      bytes: await page.locator("main").screenshot({ timeout: 4500 }),
    };
  } finally {
    clearTimeout(timer);
    await page.close().catch(()=>{});
  }
}

export function messageMode(prefs){
  return ["compat","markdown","raw"].includes(prefs.mode)?prefs.mode:prefs.plain?"raw":"compat"
}
export async function compose(t,prefs,{downloadImage=remote,session=renderer()}={}){
 const body=t.body||"",title=t.title||"",out=[]
 const mode=messageMode(prefs)
 const native=mode==="markdown"&&!t.group
 function text(value,split=chunks){
   for(const part of split(value))out.push({text:part})
 }
 try{
 if(mode==="raw"){
   text(title)
   text(body)
   return out
 }
 if(prefs.reports&&Buffer.byteLength(body)>9000){
   text((native?"# "+(title||"长消息"):"【"+(title||"长消息")+"】")+"\n"+Array.from(format(body)).slice(0,260).join("")+"…\n完整内容见附件。")
   return [...out,{name:"报告.md",bytes:Buffer.from(body),kind:"file"}]
 }
 let buf=[],images=0,renders=0
 if(title){
   if(native)buf.push("# "+title,"")
   else text("【"+title+"】")
 }
 function flush(){
   const value=buf.join("\n")
   if(native){if(value.trim())text(value,markdownChunks)}
   else text(format(value))
   buf=[]
 }
 for(const {type,lines,closed} of markdownBlocks(body)){
     if(type==="prose"&&prefs.hosts?.length){
       for(const line of lines){
         let pos=0
         if(!line.includes("\x60")&&!/^(?: {4}|\t)/.test(line)){
           for(const match of line.matchAll(/!\[[^\]]*\]\((https:\/\/[^\s)]+)\)/g)){
             if(images>=4)break
             images++
             let img
             try{img=await downloadImage(match[1],prefs.hosts)}catch{continue}
             buf.push(line.slice(pos,match.index))
             flush()
             out.push(img)
             pos=match.index+match[0].length
           }
         }
         buf.push(line.slice(pos))
       }
       continue
     }
     const visual=(type==="table"&&!native)||(closed&&["mermaid","math"].includes(type))
     if(visual&&prefs.render&&renders<3){
       renders++
       const source=type==="table"?lines.join("\n"):lines.length===1?lines[0].trim().slice(2,-2):lines.slice(1,-1).join("\n")
       let img
       try{img=await session.render(type,source)}catch{}
       if(img){flush();out.push(img);continue}
     }
     for(const line of lines)buf.push(line)
   }
   flush()
   return out
 }finally{await session.close()}
}
