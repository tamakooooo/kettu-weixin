/// <reference types="@kettuai/plugin-api" />
const local = /^http:\/\/127\.0\.0\.1:87(?:8[7-9]|9[0-9])\/?$/,
  channel = "weixin-plus";
const defaultUrl="http://127.0.0.1:8787"
/** @param {string|undefined} value */
function address(value){return (value||"").trim().replace(/\/$/,"")}
/** @param {number} status */
function httpError(status){
  return Error(status===401?"微信授权失效，请重新扫码":status===429?"微信限流，请稍后重试":status===409?"微信会话不可用，请先发消息":"微信桥接请求失败 "+status)
}
// Finds the installed bridge beside this plugin's data folder and a usable Node.js.
// No user input is placed in this command.
const launcher = [
  'd=$(dirname "$PWD"); f=""',
  'for x in "$PWD"/v-*/bridge/server.mjs "$d"/v-*/bridge/server.mjs "$PWD"/bridge/server.mjs "$d"/bridge/server.mjs; do [ -z "$f" ] && [ -f "$x" ] && f=$x; done',
  'n=""',
  'for c in "$HOME/.local/share/kettu/versions"/*/node/bin/node /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.local/bin/node" /usr/bin/node "$(command -v node 2>/dev/null)"; do',
  ' [ -x "$c" ] || continue',
  ' v=$("$c" -p "process.versions.node.split(\'.\')[0]" 2>/dev/null || echo 0)',
  ' [ "${v:-0}" -ge 24 ] && { n=$c; break; }',
  'done',
  '[ -n "$f" ] || { echo "KETTU_WEIXIN_ERROR package"; exit 64; }',
  '[ -n "$n" ] || { echo "KETTU_WEIXIN_ERROR node"; exit 65; }',
  'if [ "$1" = "serve" ]; then shift; exec "$n" "$f" --setup --plugin "$@"; else shift; exec "$n" "$(dirname "$f")/agent.mjs" "$@"; fi',
].join("\n");
const portMin=8787,portMax=8799;
/** @param {number} port */
const portEnv=(port)=>({WEIXIN_AUTO_UNLOCK:"1",WEIXIN_PORT:String(port)});
/** @param {unknown} value */
const validPort=(value)=>{const n=Number(value);return Number.isInteger(n)&&n>=portMin&&n<=portMax};
/** @returns {Promise<number|null>} */
async function savedPort(){
  const raw=await kettu.call("storage.get","autoPort");
  if(raw===""||raw===null||raw===undefined)return null;
  return validPort(raw)?Number(raw):null;
}
/** @param {number} port */
async function rememberPort(port){
  await kettu.call("storage.set","autoPort",String(port));
}
/** @param {number[]} exclude */
function randomPorts(exclude){
  const ports=[];
  for(let p=portMin;p<=portMax;p++)if(!exclude.includes(p))ports.push(p);
  for(let i=ports.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [ports[i],ports[j]]=[ports[j],ports[i]];
  }
  return ports;
}
const auto={url:defaultUrl,key:"",port:portMin,ready:false,proxy:false,processId:""};
/** @type {Promise<{url:string,key:string,port:number}>|null} */
let autoPending=null;
const autoRuntime={procId:"",early:new Map(),exits:new Map()};
/** @type {{id:string,buf:string,done:boolean,finish:(e?:Error|null,info?:{url:string,key:string})=>void}|null} */
let bridgeWaiting=null;
const autoLogin=new Set();

/** @param {string} buf */
function readyInfo(buf){
  const m=buf.match(/KETTU_WEIXIN_READY (\{[^\r\n]*\})/);
  if(!m)return null;
  try{
    const x=JSON.parse(m[1]);
    return typeof x?.url==="string"&&typeof x?.key==="string"&&x.key?{url:x.url,key:x.key}:null;
  }catch{return null}
}
kettu.on("process.output",({id,text})=>{
  if(autoRuntime.procId&&id===autoRuntime.procId){
    if(bridgeWaiting&&bridgeWaiting.id===id&&!bridgeWaiting.done){
      bridgeWaiting.buf+=text;
      const info=readyInfo(bridgeWaiting.buf);
      if(info)bridgeWaiting.finish(null,info);
    }
    return;
  }
  if(!autoRuntime.procId){
    autoRuntime.early.set(id,(autoRuntime.early.get(id)||"")+text);
    while(autoRuntime.early.size>8)autoRuntime.early.delete(autoRuntime.early.keys().next().value);
  }
});
kettu.on("process.exit",({id})=>{
  if(id!==autoRuntime.procId){
    if(!autoRuntime.procId&&!autoRuntime.exits.has(id)){
      autoRuntime.exits.set(id,true);
      while(autoRuntime.exits.size>8)autoRuntime.exits.delete(autoRuntime.exits.keys().next().value);
    }
    return;
  }
  if(bridgeWaiting&&bridgeWaiting.id===id&&!bridgeWaiting.done){
    const error=Error("auto-exit");
    // @ts-ignore Read when choosing another port after an early exit.
    error.output=bridgeWaiting.buf;
    bridgeWaiting.finish(error);
  }
  if(auto.processId===id){auto.ready=false;auto.processId="";auto.key=""}
  autoRuntime.procId="";
});

/** @param {string[]} args @param {string|undefined} input @param {number} [timeoutMs] @param {number} [port] */
async function autoHelper(args,input,timeoutMs=20000,port=portMin){
  const r=await kettu.call("process.run",{
    command:"/bin/sh",
    args:["-c",launcher,"sh","agent",...args],
    ...(input===undefined?{}:{input}),
    timeoutMs,
    env:portEnv(port),
  });
  if(r.exitCode!==0)throw Error("auto-helper");
  const lines=r.stdout.trim().split(/[\r\n]+/).filter(Boolean);
  const line=lines[lines.length-1]||"";
  if(!line)throw Error("auto-helper");
  return JSON.parse(line);
}

/** @param {number} port Start a bridge owned by this plugin process; it ends with the plugin. */
async function startAutoBridge(port){
  const started=await kettu.call("process.start",{
    command:"/bin/sh",
    args:["-c",launcher,"sh","serve"],
    env:portEnv(port),
  });
  autoRuntime.procId=started.id;
  const early=autoRuntime.early.get(started.id)||"";
  autoRuntime.early.delete(started.id);
  const died=autoRuntime.exits.get(started.id);
  autoRuntime.exits.delete(started.id);
  if(died){
    autoRuntime.procId="";
    const error=Error("auto-exit");
    // @ts-ignore Read when choosing another port after an early exit.
    error.output=early;
    throw error;
  }
  return await new Promise((resolve,reject)=>{
    const w={
      id:started.id,buf:early,done:false,
      /** @param {Error|null} [e] @param {{url:string,key:string}} [info] */
      finish(e,info){
        if(w.done)return;
        w.done=true;
        clearTimeout(timer);
        if(bridgeWaiting===w)bridgeWaiting=null;
        if(e){
          if(autoRuntime.procId===started.id)autoRuntime.procId="";
          void kettu.call("process.kill",{id:started.id}).catch(()=>{});
          reject(e);
        }else resolve(/** @type {{url:string,key:string}} */ (info));
      },
    };
    bridgeWaiting=w;
    const timer=setTimeout(()=>w.finish(Error("auto-timeout")),12000);
    const info=readyInfo(early);
    if(info)w.finish(null,info);
  });
}

/** @param {string} path @param {object} data @param {number} port */
async function autoPost(path,data,port){
  const result=await autoHelper(["post",path],JSON.stringify(data),path==="/poll"?56000:20000,port);
  if(result&&result.__offline){auto.ready=false;auto.key="";throw Error("auto-offline")}
  if(result&&result.__error)throw Error("auto-"+result.__error);
  if(result&&typeof result.__status==="number")throw httpError(result.__status);
  return result;
}

/** @param {number} port */
async function probePort(port){
  let info=null;
  try{info=await autoHelper(["info"],undefined,12000,port)}catch{}
  if(info?.reason==="locked")return {locked:true};
  if(info?.ok&&typeof info.key==="string"&&info.key)
    return {info:{url:typeof info.url==="string"?info.url:"http://127.0.0.1:"+port,key:info.key}};
  return {};
}

/** @param {number} port @param {{url:string,key:string}|null} existing */
async function adoptPort(port,existing){
  auto.port=port;
  if(existing){
    auto.url=existing.url;
    auto.key=existing.key;
    try{
      await autoPost("/manage",{action:"status"},port);
      auto.ready=true;
      return {url:auto.url,key:auto.key,port};
    }catch(e){
      if(e instanceof Error&&e.message.startsWith("微信"))throw e;
    }
  }
  const started=await startAutoBridge(port);
  auto.url=started.url;
  auto.key=started.key;
  auto.processId=autoRuntime.procId;
  auto.ready=true;
  return {url:auto.url,key:auto.key,port};
}

async function ensureAuto(){
  if(auto.ready&&auto.key)return {url:auto.url,key:auto.key,port:auto.port};
  if(autoPending)return autoPending;
  autoPending=(async()=>{
    try{
      const saved=await savedPort();
      if(saved!==null){
        const probed=await probePort(saved);
        if(probed.locked)throw Error("auto-locked");
        const result=await adoptPort(saved,probed.info||null);
        await rememberPort(saved);
        return result;
      }
      // Upgrades keep an existing automatic account on the default port.
      const legacy=await probePort(portMin);
      if(legacy.info){
        const result=await adoptPort(portMin,legacy.info);
        await rememberPort(portMin);
        return result;
      }
      // First run picks a random free port and saves it; later runs reuse it.
      let lastError=null;
      for(const port of randomPorts(legacy.locked?[portMin]:[]).slice(0,3)){
        try{
          const result=await adoptPort(port,null);
          await rememberPort(port);
          return result;
        }catch(e){
          lastError=e;
          const output=e&&typeof e==="object"&&"output" in e?String(e.output):"";
          if(e instanceof Error&&(e.message!=="auto-exit"||output.includes("KETTU_WEIXIN_ERROR")))break;
        }
      }
      throw lastError||Error("auto-exit");
    }finally{autoPending=null}
  })();
  return autoPending;
}

/** @param {{url:string,key:string,port?:number}} a */
function autoClient(a){
  const direct=connect(a,true);
  const port=a.port||auto.port;
  return {
    url:direct.url,shared:true,auto:true,headers:direct.headers,
    /** @param {string} path @param {object} data */
    async post(path,data={}){
      if(auto.proxy||path==="/manage")return autoPost(path,data,port);
      try{return await direct.post(path,data)}
      catch(e){
        if(e instanceof Error&&e.message.startsWith("微信"))throw e;
        const result=await autoPost(path,data,port).catch(()=>{throw e});
        auto.proxy=true;
        return result;
      }
    },
  };
}

async function sharedClient(){
  const configured=await kettu.call("settings.get","bridgeUrl")
  const url=address(typeof configured==="string"?configured:"")||defaultUrl
  const key=await kettu.call("settings.secret","bridgeKey")
  if(key)return connect({url,key},true)
  // A non-default address without its key is an explicit manual setup.
  if(url!==defaultUrl)throw Error("setup")
  return autoClient(await ensureAuto())
}

/** @param {string} connection */
async function client(connection) {
  const config = await kettu.call("bots.credentials", { channel, connection });
  const url = address(config.url)
  if(config.key)return connect({url:url||defaultUrl,key:config.key},false)
  const shared=await sharedClient()
  // The manifest default URL means automatic; a key from plugin settings must never
  // go to an unrelated local service on an explicitly configured port.
  if(url&&url!==defaultUrl&&url!==shared.url)throw Error("微信桥接端口与插件设置不同，请填写该端口的密钥")
  return shared
}
/** @param {string} connection @param {string} identity @param {boolean} shared */
async function checkIdentity(connection,identity,shared){
  if(!identity)throw Error("微信桥接未返回账号")
  const name="bound."+connection
  const bound=await kettu.call("storage.get",name)
  if(shared&&bound&&bound!==identity)throw Error("微信账号已变更，请重新绑定渠道")
  if(bound!==identity)await kettu.call("storage.set",name,identity)
}
/** @param {{url:string,key:string}} config @param {boolean} shared */
function connect(config,shared) {
  const url=config.url
  if (!local.test(url) || !config.key) throw Error("检查本机地址与密钥");
  const headers = { Authorization: "Bearer " + config.key };
  return {
    url,shared,auto:false,
    headers,
    /** @param {string} path @param {object} data */
    async post(path, data = {}) {
      const r = await kettu.call("network.fetch", url + path, {
        method: "POST",
        headers,
        body: JSON.stringify(data),
        timeoutMs: 50000,
        redirect: "manual",
      });
      if (r.status !== 200) throw httpError(r.status);
      return JSON.parse(r.body);
    },
  };
}
kettu.on("botChannel.test", async ({ connection }) => {
  try {
    if (!connection) throw Error();
    return {
      ok: true,
      identity: await (
        await client(connection.id)
      ).post("/identity", { verify: true }),
    };
  } catch (e) {
    return {
      ok: false,
      error:
        e instanceof Error && e.message.startsWith("微信")
          ? e.message
          : "请先启动微信桥接服务并核对密钥",
    };
  }
});
/** @type {Map<string,object>} */
const active = new Map();
/** @param {string} connection @param {object} token */
async function listen(connection, token) {
  let ack = "",
    failures = 0;
  const live = () => active.get(connection) === token;
  const base = { channel, connection };
  while (live()) {
    try {
      const c = await client(connection);
      const identity = await c.post("/identity");
      if (!live()) return;
      await checkIdentity(connection,identity.id,c.shared);
      if (!live()) return;
      await kettu.call("bots.channelStatus", {
        ...base,
        state: "connecting",
        identity,
      });
      while (live()) {
        const batch = await c.post("/poll", { ack });
        if (!live()) return;
        if (!batch.unverified && (!ack || failures))
          await kettu.call("bots.channelStatus", {
            ...base,
            state: "connected",
            identity,
          });
        for (const row of batch.rows) {
          const files = [];
          for (const f of row.media) {
            const r = await kettu
              .call(
                "network.download",
                c.url + "/media/" + encodeURIComponent(f.id),
                { headers: c.headers, redirect: "manual" },
              )
              .catch(() => null);
            if (r?.file) {
              const ext = r.headers["x-image-type"];
              files.push({
                name:
                  f.image && /^(jpg|gif|png|webp|bin)$/.test(ext)
                    ? "photo-" + (files.length + 1) + "." + ext
                    : f.name,
                handle: r.file.handle,
              });
            } else row.text += "\n[附件接收失败或超出 10 MB：" + f.name + "]";
          }
          if (!live()) return;
          const result = await kettu.call("bots.inbound", {
            ...base,
            chatId: row.user,
            senderId: row.sender || row.user,
            senderLabel: "微信用户",
            isDirect: !row.group,
            dedupId: identity.id + ":" + row.user + ":" + row.id,
            messageId: row.id,
            text: row.text,
            quoted: row.quoted,
            files,
          });
          if (result.action === "routed" && !row.group)
            void c
              .post("/typing", { user: row.user, id: row.id })
              .catch(() => {});
        }
        ack = batch.id;
        failures = 0;
        if (!batch.rows.length)
          await new Promise((resolve) => setTimeout(() => resolve(null), 800));
      }
    } catch (e) {
      if (!live()) return;
      const detail =
        e instanceof Error && e.message.startsWith("微信")
          ? e.message
          : "请检查本机服务和微信登录状态";
      const expired = detail.includes("授权失效");
      ack = "";

      await kettu
        .call("bots.channelStatus", {
          ...base,
          state: expired ? "error" : "reconnecting",
          detail,
        })
        .catch(() => {});
      await new Promise((resolve) =>
        setTimeout(
          () => resolve(null),
          Math.min(30000, 1000 * 2 ** failures++),
        ),
      );
    }
  }
}
kettu.on("botChannel.start", ({ connection }) => {
  if (connection) {
    const token = {};
    active.set(connection.id, token);
    labels.set(connection.id, connection.botName);
    void listen(connection.id, token);
  }
});
kettu.on("botChannel.stop", ({ connection }) => {
  if (connection) {
    active.delete(connection);
    labels.delete(connection);
  }
});
/** @param {import('@kettuai/plugin-api').BotChannelReplyEvent | import('@kettuai/plugin-api').BotChannelSendEvent} e */
async function deliver(e) {
  if (!e.connection) throw Error("缺少渠道连接");
  const c = await client(e.connection);
  if(c.shared)await checkIdentity(e.connection,(await c.post("/identity")).id,true)
  const { title, body, files = [] } = e.payload;
  const id = "messageId" in e ? e.messageId : null;
  const status = "status" in e.payload ? e.payload.status : undefined;
  const delivery =
    ("deliveryId" in e && e.deliveryId) ||
    id ||
    (await kettu.call("random.bytes", 16));
  const target = {
    user: e.chatId,
    id,
    status,
    delivery,
    group: "isDirect" in e ? !e.isDirect : false,
  };
  if (title || body || status)
    await c.post("/text", {
      ...target,
      title,
      body:
        body ||
        {
          accepted: "已接收任务",
          running: "正在处理…",
          waiting_user: "等待确认",
          failed: "任务失败",
          done: "",
        }[status || "done"],
    });
  for (const [index, f] of files.entries()) {
    const r = await kettu.call("network.upload", {
      url: c.url + "/send",
      headers: {
        ...c.headers,
        "X-Target": encodeURIComponent(
          JSON.stringify({ ...target, index, name: f.name, kind: f.kind }),
        ),
      },
      file: { handle: f.handle },
    });
    if (r.status !== 200) throw Error("微信附件发送失败");
  }
}
kettu.on("botChannel.reply", deliver);
kettu.on("botChannel.send", async (e) => {
  try {
    await deliver(e);
    return { ok: true };
  } catch {
    return { ok: false, error: "请检查微信会话和附件大小" };
  }
});

/** @param {string} id */
async function management(id) {
  if (id) {
    if (!active.has(id)) throw Error("offline");
    return client(id);
  }
  return sharedClient()
}
/** @param {string} locale */
function language(locale) {
  /** @param {string} zh @param {string} en */
  return (zh, en) => (locale.startsWith("zh") ? zh : en);
}
const labels = new Map();
kettu.on("view.data", async ({ params, locale }) => {
  const tr = language(locale);
  /** @type {import('@kettuai/plugin-api').PageBlock[]} */
  const blocks = [];
  const options = [...active.keys()].map((key) => ({
    value: key,
    label: labels.get(key) || key,
  }));
  // Opening the plugin page shows the first running connection right away.
  // Only an explicit "setup" choice (empty connection) uses the setup fields.
  const id = params?.connection ?? options[0]?.value ?? "";
  if (options.length)
    blocks.push({
      type: "form",
      id: "account",
      fields: [
        {
          key: "connection",
          type: "choice",
          label: tr("管理连接", "Connection"),
          value:
            params?.connection === undefined ? options[0].value : id || "setup",
          options: [
            ...options,
            { value: "setup", label: tr("首次扫码", "New account") },
          ],
        },
      ],
      submit: { id: "switch", label: tr("切换", "Switch") },
    });
  const refresh = { id: "refresh", label: tr("刷新", "Refresh") };
  try {
    const c = await management(id);
    let s = await c.post("/manage", { action: "status" });
    // Opening the page is enough: request a QR as soon as the bridge is reachable.
    const loginKey = c.url + "|" + (s.account || "");
    if ((!s.account || s.expired) && s.phase === "idle" && !autoLogin.has(loginKey)) {
      autoLogin.add(loginKey);
      try {
        s = await c.post("/manage", { action: "login" });
      } catch (e) {
        autoLogin.delete(loginKey);
        throw e;
      }
    } else if (s.account && !s.expired && !["loading", "scan", "verify"].includes(s.phase)) {
      autoLogin.delete(loginKey);
    }
    const waiting = ["scan", "loading", "verify"].includes(s.phase);
    const text =
      s.phase === "failed"
        ? tr("扫码超时或网络异常，请重试", "Login failed. Try again.")
        : s.phase === "mismatch"
          ? tr(
              "微信返回的 Bot 标识已改变，原绑定已保留。请用原账号重试或在新端口配对。",
              "Weixin returned a different bot ID. Existing settings preserved. Retry with the original account or pair on another port.",
            )
          : s.phase === "loading"
            ? tr("正在请求微信授权…", "Requesting authorization…")
            : s.phase === "scan"
              ? tr("用微信扫码并确认", "Scan and confirm in Weixin")
              : s.phase === "verify"
                ? tr("请在下方输入微信验证码", "Enter the Weixin code below")
            : s.expired
              ? tr("授权过期，请重新扫码", "Authorization expired")
              : s.online
                ? tr("微信在线", "Online")
                : s.account
                  ? tr(
                      "已授权，等待渠道收取消息",
                      "Authorized · waiting for channel",
                    )
                  : tr("请扫码登录", "Scan to sign in");
    blocks.push({
      type: "notice",
      title: text,
      text: (c.shared?(c.auto?tr("自动配置","Automatic"):tr("插件设置","Plugin settings")):tr("渠道独立配置","Channel override"))+" · "+c.url + (s.account ? "  ·  " + s.account : ""),
      tone:
        waiting ? "info" : s.expired || ["failed", "mismatch"].includes(s.phase)
          ? "warning"
          : s.online
            ? "success"
            : "info",
      actions: waiting
        ? [refresh]
        : [
            {
              id: "login",
              label: s.account
                ? tr("重新扫码", "Sign in again")
                : tr("获取二维码", "Get QR code"),
              primary: true,
            },
            refresh,
          ],
    });
    if (
      c.shared &&
      s.account &&
      !s.online &&
      !s.expired &&
      !waiting &&
      !["failed", "mismatch"].includes(s.phase)
    )
      blocks.push({
        type: "notice",
        tone: "info",
        title: tr("最后一步：在 Bot 里添加微信 Bot", "Last step: add Weixin Bot to the Bot"),
        text: tr(
          "打开目标 Bot 的「渠道」→ 添加「微信 Bot」，本机地址保持默认、桥接密钥留空并连接；之后在微信里按 Kettu 的提示发送 /pair 验证码。已添加则稍等或刷新，或重新开启该渠道；连接后这里显示「微信在线」。",
          "Open the target Bot's Entries, add Weixin Bot, keep the default URL and leave the key blank, then connect; in Weixin, send /pair with the code Kettu shows. If already added, wait or Refresh, or turn that channel off and on again; this page shows Online once connected.",
        ),
      });
    if (s.phase === "scan" && s.image?.startsWith("data:image/png;base64,"))
      blocks.push({
        type: "image",
        src: s.image,
        alt: tr("微信授权二维码", "Weixin QR code"),
        caption: tr(
          "用手机微信扫描并确认。请勿分享二维码。",
          "Scan in Weixin. Keep this QR private.",
        ),
      });
    if (s.phase === "verify")
      blocks.push({
        type: "form",
        id: "verify",
        fields: [
          {
            type: "secret",
            label: tr("微信验证码", "Weixin verification code"),
            key: "code",
            required: true,
            maxLength: 10,
          },
        ],
        submit: { id: "verify", primary: true, label: tr("确认", "Verify") },
      });
    const p = s.prefs;
    if (!waiting) {
      /** @type {import('@kettuai/plugin-api').PageFormField[]} */
      const fields = [{
        type:"choice",key:"mode",label:tr("消息格式","Message format"),
        value:p.mode||(p.plain?"raw":"compat"),
        description:tr("原生排版由微信客户端决定，群聊回退为兼容模式。完全原文仅按长度分段。","Native rendering depends on Weixin. Groups use compatibility mode. Raw only splits by length."),
        options:[{value:"compat",label:tr("兼容纯文本","Compatible text")},{value:"markdown",label:tr("原生 Markdown（私聊）","Native Markdown (DM)")},{value:"raw",label:tr("完全原文","Unmodified text")}]
      }];
      for (const [key, zh, en] of [
        ["progress", "通知任务进度", "Progress updates"],
        ["typing", "显示正在输入", "Typing indicator"],
        [
          "combine",
          "合并同批私聊中 3 秒内的连续图片及后续说明",
          "Group adjacent photos and captions within 3s",
        ],
        [
          "reports",
          "长消息附 Markdown 原文件",
          "Attach long reports as Markdown",
        ],
        [
          "render",
          "Mermaid 和公式转图，兼容模式另含表格",
          "Render Mermaid and math, plus tables in compatible mode",
        ],
      ])
        fields.push({
          type: "switch",
          key,
          label: tr(zh, en),
          value: !!p[key],
        });
      fields.push(
        {
          type: "text",
          key: "hosts",
          label: tr("可下载图片的域名", "Allowed image hosts"),
          value: p.hosts.join(", "),
          description: tr(
            "只填可信 HTTPS 域名，逗号分隔。留空只发链接。",
            "Comma-separated HTTPS hosts. Empty sends links only.",
          ),
        },
        {
          type: "text",
          key: "groups",
          label: tr(
            "允许的微信群 ID · 实验功能",
            "Allowed group IDs · experimental",
          ),
          value: p.groups.join(", "),
          description: tr(
            "默认关闭。多个 ID 用逗号分隔，还需通过 Bot 渠道权限检查。",
            "Off by default. Separate IDs with commas. Bot permissions still apply.",
          ),
        },
      );
      blocks.push({
        type: "form",
        id: "options",
        title: tr("消息与附件", "Messages and files"),
        fields,
        submit: {
          id: "save",
          label: tr("保存设置", "Save settings"),
          primary: true,
        },
      });
    }
    return { blocks, refreshSeconds: waiting ? 5 : 30 };
  } catch (e) {
    const setup = e instanceof Error && e.message === "setup";
    const locked = e instanceof Error && e.message === "auto-locked";
    blocks.push({
      type: "notice",
      tone: "warning",
      title: setup
        ? tr("填写该端口的桥接密钥", "Enter this port's bridge key")
        : locked
          ? tr("该端口需要手动解锁", "This port needs manual unlock")
          : tr("无法连接本机微信服务", "Could not connect to the local bridge"),
      text: setup
        ? tr(
            "填写了非默认地址时，还需要在下方「高级 · 桥接密钥」填写该端口的密钥。默认地址无需填写，会自动配置。",
            "When a non-default address is set, also enter its key under “Advanced · Bridge key” below. The default address needs no fields; it is configured automatically.",
          )
        : locked
          ? tr(
              "该端口已有口令保护的微信账号。请在下方填写该端口的桥接密钥，或在「高级 · 本机地址」换一个空闲端口自动配置。",
              "This port already has a passphrase-protected Weixin account. Enter its bridge key below, or set a free port under “Advanced · Local URL” to configure automatically.",
            )
          : tr(
              "请点「刷新」重试。仍失败时，请确认已安装 Node.js 24 或更高版本、8787–8799 中有空闲端口；也可在下方高级设置填写本机地址和桥接密钥。",
              "Select Refresh to retry. If it still fails, check that Node.js 24 or later is installed and a port in 8787–8799 is free, or fill in the advanced URL and bridge key below.",
            ),
      actions: [refresh],
    });
    return { blocks };
  }
});
kettu.on("view.action", async ({ action, params, values, locale }) => {
  const tr = language(locale);
  if (action === "switch")
    return {
      open: {
        view: "manage",
        params: {
          connection:
            values?.connection === "setup"
              ? ""
              : String(values?.connection || ""),
        },
      },
    };
  try {
    if (["login", "save", "verify"].includes(action)) {
      const c = await management(params?.connection ?? active.keys().next().value ?? "");
      if (action === "verify" && !/^\d{4,10}$/.test(String(values?.code || "")))
        return { error: tr("请检查验证码", "Check verification code") };
      await c.post("/manage", { ...values, action, ...(action==="save"&&values?.mode?{plain:values.mode==="raw"}:{}) });
    }
    await kettu.call("views.refresh", { view: "manage" });
    return action === "save" ? { notice: tr("已保存", "Saved") } : {};
  } catch {
    return { error: tr("请检查本机微信服务", "Check the local bridge") };
  }
});
