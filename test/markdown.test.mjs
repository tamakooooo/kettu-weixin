import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {loadPlugin} from "@kettuai/plugin-api/testing";
import {compose,renderer} from "../bridge/compose.mjs";
import {markdownChunks} from "../bridge/format.mjs";
import {imageType} from "../bridge/weixin.mjs";
import {chromiumOptions} from "../bridge/platform.mjs";

const sample = readFileSync(new URL("sample.md",import.meta.url),"utf8")
test("原生私聊保留样例格式，默认和群聊使用兼容排版",async()=>{
  const prefs={mode:"markdown"}
  assert.deepEqual(await compose({body:sample},prefs),[{text:sample}])
  assert.deepEqual(await compose({body:sample,title:"标题"},prefs),[{text:"# 标题\n\n"+sample}])
  const fallback=await compose({body:sample},{})
  assert.deepEqual(await compose({body:sample,group:true},prefs),fallback)
  assert.match(fallback[0].text,/【微信增强排版测试】/)
  assert.match(fallback[0].text,/项目：图片/)
})
test("完全原文与旧版 plain 不修改标题、长文或换行，不下载图片也不转图",async()=>{
  const body="![图](https://example.org/a)\r\n$$x$$\r\n"+"猫🐱 ".repeat(1800)
  let attempts=0
  let closed=0
  for(const mode of [{mode:"raw"},{plain:true}]){
    const out=await compose({title:"**标题**",body},{...mode,reports:true,render:true,hosts:["example.org"]},{downloadImage(){attempts++},session:{render(){attempts++},close(){closed++}}})
    assert.equal(out[0].text,"**标题**")
    assert.ok(out.every(x=>x.text&&Buffer.byteLength(x.text)<=3000))
    assert.equal(out.slice(1).map(x=>x.text).join(""),body)
  }
  assert.equal(attempts,0)
  assert.equal(closed,2)
})
test("代码围栏按行分段，超长单行保留中文和 emoji",()=>{
  for(const body of [["一","二","三","四","五","六","七"].join("\n"),"猫🐱".repeat(100)]){
    const parts=markdownChunks("~~~js\n"+body+"\n~~~",28)
    assert.ok(parts.length>1)
    assert.ok(parts.every(p=>Buffer.byteLength(p)<=28&&p.startsWith("~~~js\n")&&p.endsWith("\n~~~")))
    assert.equal(parts.map(p=>p.slice(6,-4)).join("").replaceAll("\n",""),body.replaceAll("\n",""))
  }
  const block="~~~txt\nx\n~~~"
  assert.deepEqual(markdownChunks("a".repeat(20)+"\n"+block,24),["a".repeat(20),block])
})
test("长表格重复表头，宽度超限时仍保留全部字符",()=>{
  for(const head of ["|名|值|\n|---|---|","|名|\n|---|"]){
    const rows=Array.from({length:11},(_,i)=>head.includes("值")?"|苹果|"+i+"|":"|苹果"+i+"|")
    const parts=markdownChunks([head,...rows].join("\n"),50)
    assert.ok(parts.length>1)
    assert.ok(parts.every(p=>p.startsWith(head+"\n")&&Buffer.byteLength(p)<=50))
    assert.deepEqual(parts.flatMap(p=>p.split("\n").slice(2)),rows)
    const wide=head+"\n|"+"🍎".repeat(100)+"|"
    assert.equal(markdownChunks(wide,50).join(""),wide)
  }
})
test("图片下载和渲染分别最多尝试四次、三次，失败保留链接和源码",async()=>{
  const body=Array.from({length:5},(_,i)=>'![图](https://example.org/'+i+')\n$$'+i+'$$').join("\n")
  let images=0, renders=0, closed=0
  const out=await compose({body},{mode:"markdown",render:true,hosts:["example.org"]},{
    async downloadImage(){if(++images===1)throw Error();return {name:"image.png"}},
    session:{async render(){if(++renders===1)throw Error();return {name:"math.png"}},close(){closed++}}
  })
  assert.deepEqual([images,renders,closed],[4,3,1])
  assert.deepEqual(out.filter(x=>x.name).map(x=>x.name),["image.png","math.png","image.png","math.png","image.png"])
  assert.match(out[0].text,/example.org\/0\)\n\$\$0\$\$/)
  assert.match(out.at(-1).text,/example.org\/4\)\n\$\$4\$\$/)
})
test("原生模式只渲染独立公式与 Mermaid，代码示例中的链接不下载",async()=>{
  const input="~~~md\n![图](https://example.org/a)\n$$x$$\n~~~\n"+sample
  let attempts=0
  const out=await compose({body:input},{mode:"markdown",hosts:["example.org"],render:true},{
    downloadImage(){attempts++},session:{render(type){return {name:type}},close(){}}
  })
  assert.equal(attempts,0)
  assert.match(out[0].text,/\| 项目 \| 示例 \|/)
  assert.deepEqual(out.filter(x=>x.name).map(x=>x.name),["math","mermaid"])
})
test("多个图块共用一次 Chromium 启动并关闭浏览器",{skip:!process.env.TEST_CHROME},async()=>{
  let count=0,browser
  const session=renderer(async()=>{
    count++
    const {chromium}=await import("../bridge/node_modules/playwright-core/index.mjs")
    browser=await chromium.launch(chromiumOptions())
    return browser
  })
  const output=await compose({body:sample},{render:true},{session})
  assert.equal(count,1)
  assert.deepEqual(output.filter(x=>x.kind==="image").map(x=>[x.name,imageType(x.bytes)]),[["table.png","png"],["math.png","png"],["mermaid.png","png"]])
  assert.equal(browser.isConnected(),false)
})
