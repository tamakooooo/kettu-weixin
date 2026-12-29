import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const source=fileURLToPath(new URL('.',import.meta.url))
const dir=mkdtempSync(join(tmpdir(),'weixin-a3-'))
const plugin=join(dir,'plugin')
mkdirSync(join(plugin,'sh.kettu'),{recursive:true})
const manifest=JSON.parse(readFileSync(join(source,'plugin.json')))
const ext=manifest.extensions['sh.kettu']
const title={en:'Weixin Plus', 'zh-CN':'微信增强'}
manifest.displayName='微信增强 · Weixin Plus'
ext.title=title
ext.category='bots'
ext.botChannels[0].id='weixin-bridge'
ext.botChannels[0].title=title
ext.botChannels[0].shortLabel='WX+'
ext.slots[0].id='weixin-bridge'
ext.slots[0].title=ext.views[0].title=title
const script=readFileSync(join(source,'sh.kettu/main.js'),'utf8').replace('channel = "weixin"','channel = "weixin-bridge"')
if(!script.includes('channel = "weixin-bridge"'))throw Error('channel missing')
writeFileSync(join(plugin,'sh.kettu/main.js'),script)
writeFileSync(join(plugin,'plugin.json'),JSON.stringify(manifest,null,2))
for(const file of ['A3.md','README.md','linux.sh','test/linux.test.mjs',...['compose','format','platform','server','start','state','weixin'].map(name=>'bridge/'+name+'.mjs'),'bridge/package.json','bridge/package-lock.json']){
 const target=join(dir,file)
 mkdirSync(join(target,'..'),{recursive:true})
 copyFileSync(join(source,file),target)
}
const output=join(source,'..','kettu-weixin-a3.tar.gz')
execFileSync('tar',['-czf',output,'-C',dir,'plugin','bridge','test','linux.sh','README.md','A3.md'],{env:{...process.env,COPYFILE_DISABLE:'1'}})
console.log(dir)
