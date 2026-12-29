import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  api,
  parseMessage,
  read,
  download,
  upload,
  send,
  imageType,
  typing,
} from "./weixin.mjs";
import { journal, retry, recent, hash } from "./state.mjs";
import { compose, messageMode } from "./compose.mjs";

// Only combine adjacent single-sender photo captions inside one acknowledged batch.
export function combine(rows) {
  const out = [];
  for (const row of rows) {
    const prev = out.at(-1);
    const gap = row.time - prev?.time;
    if (
      prev &&
      !row.group &&
      !prev.group &&
      !row.quoted &&
      !prev.quoted &&
      prev.user === row.user &&
      gap >= 0 &&
      gap <= 3000 &&
      prev.media.length + row.media.length <= 5 &&
      prev.media.length &&
      !prev.text &&
      prev.media.every((f) => f.image) &&
      (row.media.length
        ? row.media.every((f) => f.image)
        : row.text && !/^\s*[\/@]/.test(row.text))
    ) {
      prev.media.push(...row.media);
      prev.text = row.text;
      prev.time = row.time;
      prev.id = row.id;
    } else out.push(row);
  }
  return out;
}

export function bridge(a, save, store = { data: {}, flush() {} }, manage) {
  const contexts = new Map(store.data.contexts),
    history = new Map(store.data.history),
    media = new Map();
  const deliver = journal(store),
    prefs = (store.data.prefs ??= {
      progress: true,
      typing: true,
      groups: [],
      hosts: [],
      reports: true,
    });
  prefs.mode=messageMode(prefs)
  const rooms = new Set(store.data.rooms);
  let pending,
    busy = false,
    expired = false,
    online = false,
    lastPoll = 0;
  const queued = [];
  function page(rows, cursor) {
    let group = [],
      size = 0;
    for (const row of rows) {
      const n = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (size + n > 235000 && group.length) {
        queued.push({ rows: group, id: randomUUID(), cursor: a.cursor });
        group = [];
        size = 0;
      }
      group.push(row);
      size += n;
    }
    queued.push({ rows: group, id: randomUUID(), cursor });
  }
  function remember(chat, id, item) {
    recent(history, JSON.stringify([chat, String(id)]), item, 80);
    store.data.history = [...history];
  }
  function identity() {
    return { id: a.id, label: "微信 " + a.id };
  }
  async function poll(ack, probe = false) {
    if (pending && ack === pending.id) {
      if (a.cursor !== pending.cursor) {
        save({ ...a, cursor: pending.cursor });
        a.cursor = pending.cursor;
      }
      for (const row of pending.rows)
        for (const f of row.media) media.delete(f.id);
      pending = queued.shift();
    }
    if (!pending) {
      let r;
      try {
        r = await api(
          a,
          "getupdates",
          { get_updates_buf: a.cursor },
          probe ? 8000 : 40000,
        );
      } catch (e) {
        if (e.name === "TimeoutError")
          return { id: "", rows: [], unverified: !online };
        throw e;
      }
      online = true;
      lastPoll = Date.now();
      const rows = [];
      for (const m of r.msgs || []) {
        const row = parseMessage(m, media, history, prefs.groups, a.id);
        if (!row) continue;
        if (row.group) {
          rooms.add(row.user);
          store.data.rooms = [...rooms];
        }
        if (Buffer.byteLength(JSON.stringify(row)) > 230000)
          row.text = row.text.slice(0, 30000) + "\n[消息太长，请分开发送]";
        if (m.context_token || !contexts.has(row.user)) {
          for (const k of [row.user, row.user + "\n" + row.id])
            recent(contexts, k, m.context_token || null, 1000);
        }
        remember(row.user, row.id, {
          text: row.text.slice(0, 1500),
          files: m.item_list
            .filter(
              (i) =>
                i.image_item || i.file_item || i.video_item || i.voice_item,
            )
            .slice(0, 5),
        });
        row.time = Number(m.create_time_ms) || undefined;
        rows.push(row);
      }
      if (rows.length) {
        store.data.contexts = [...contexts];
        store.flush();
      }
      page(prefs.combine ? combine(rows) : rows, r.get_updates_buf || a.cursor);
      pending = queued.shift();
    }
    return {
      rows: pending.rows.filter(
        (r) => !r.group || prefs.groups.includes(r.user),
      ),
      id: pending.id,
    };
  }
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    function fail(status) {
      res.writeHead(status);
      res.end();
    }
    const expected = Buffer.from("Bearer " + a.key),
      got = Buffer.from(req.headers.authorization || "");
    if (
      req.headers.origin ||
      got.length !== expected.length ||
      !timingSafeEqual(got, expected)
    )
      return fail(403);
    const path = req.url;
    try {
      if (req.method === "GET" && path.startsWith("/media/")) {
        const f = media.get(path.slice(7));
        if (!f) return fail(404);
        const b = await retry(() => download(f));
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": b.length,
          "X-Image-Type": imageType(b) || "bin",
        });
        return res.end(b);
      }
      if (req.method !== "POST") return fail(405);
      const file = path === "/send";
      const t = JSON.parse(
        file
          ? decodeURIComponent(req.headers["x-target"])
          : String(await read(req, 262144)),
      );
      if (path === "/manage") {
        if (t.action === "save") {
          if(t.mode!==undefined&&!["compat","markdown","raw"].includes(t.mode))return fail(400)
          if(t.mode!==undefined||typeof t.plain==="boolean")prefs.mode=messageMode(t)
          prefs.plain=prefs.mode==="raw"
          const cleanList = (x) =>
            String(x || "")
              .split(/[\s,，]+/)
              .filter(Boolean)
              .slice(0, 30);
          for (const k of [
            "progress",
            "typing",
            "reports",
            "render",
            "combine",
          ])
            if(typeof t[k]==="boolean")prefs[k] = t[k];
          if(typeof t.groups==="string")prefs.groups = cleanList(t.groups);
          if(typeof t.hosts==="string")prefs.hosts = cleanList(t.hosts)
            .map((x) => x.toLowerCase())
            .filter((x) => /^[a-z0-9.-]+$/i.test(x));
          store.flush();
        }
        const state = await manage?.(t);
        if (state?.ready) expired = false;
        return res.end(
          JSON.stringify({
            prefs,
            account: a.id,
            online: online && Date.now() - lastPoll < 90000,
            expired,
            ...state,
          }),
        );
      }
      if (expired || (!a.token && manage)) return fail(401);
      if (path === "/identity") {
        if (t.verify && !busy && !pending) {
          busy = true;
          try {
            await poll("", true);
          } finally {
            busy = false;
          }
        }
        return res.end(JSON.stringify(identity()));
      }
      if (path === "/poll") {
        if (busy) return fail(409);
        busy = true;
        try {
          return res.end(JSON.stringify(await poll(t.ack)));
        } finally {
          busy = false;
        }
      }
      if (!file && path !== "/text" && path !== "/typing") return fail(404);
      if (rooms.has(t.user)) t.group = true;
      if (t.group && (!rooms.has(t.user) || !prefs.groups.includes(t.user)))
        return fail(403);
      if (!contexts.has(t.user)) return fail(409);
      t.context = contexts.get(t.user + "\n" + t.id) || contexts.get(t.user);
      t.discard = (refused) => {
        for (const [k, v] of contexts)
          if ((k === t.user || k.startsWith(t.user + "\n")) && v === refused)
            contexts.set(k, null);
        if (t.context === refused) t.context = null;
        store.data.contexts = [...contexts];
        store.flush();
      };
      const busyStatus = ["accepted", "running"].includes(t.status);
      if (!t.group && prefs.typing && (path === "/typing" || t.status))
        void typing(a, t, path === "/typing" || busyStatus ? 1 : 2).catch(
          () => {},
        );
      if (path === "/typing" || (!file && busyStatus && !prefs.progress))
        return res.end("{}");
      const bytes = file ? await read(req) : null;
      const job = hash(
        JSON.stringify([
          t.delivery || t.id || randomUUID(),
          t.status,
          t.index,
          t.name,
          t.body,
          t.title,
          bytes && hash(bytes),
        ]),
      );
      await deliver(t.user, job, async (part) => {
        const units = file ? [{ ...t, bytes }] : await compose(t, prefs);
        for (const [index, u] of units.entries()) {
          await part(index, async (clientId) => {
            const target = { ...t, clientId, kind: u.kind, name: u.name };
            const result = u.bytes
              ? await upload(a, target, u.bytes)
              : await send(a, target, { type: 1, text_item: { text: u.text } });
            if (result?.message_id)
              remember(t.user, result.message_id, {
                text: u.text?.slice(0, 1500) || u.name,
                files: result.attachment ? [result.attachment] : [],
              });
          });
        }
      });
      res.end("{}");
    } catch (e) {
      if (path === "/poll" || path === "/identity") online = false;
      if (
        (e.code === -14 || e.code === 401) &&
        (path === "/poll" || path === "/identity")
      ) {
        expired = true;
        return fail(401);
      }
      if (e.code === -14) return fail(409);
      if (e.code === -2 || e.code === 429) return fail(429);
      fail(502);
    }
  });
}
if (
  import.meta.main ??
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
)
  import("./start.mjs")
    .then((m) => m.start())
    .catch(() => {
      console.error("启动失败，请检查解锁凭据、运行目录、端口和网络");
      process.exitCode = 1;
    });
