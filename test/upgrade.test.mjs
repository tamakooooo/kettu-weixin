import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugin } from "@kettuai/plugin-api/testing";
import { bridge, combine } from "../bridge/server.mjs";
import { manager } from "../bridge/start.mjs";
import { journal, vault, retry } from "../bridge/state.mjs";
import { compose, remote, render } from "../bridge/compose.mjs";
import { chunks } from "../bridge/format.mjs";
import { parseMessage, imageType } from "../bridge/weixin.mjs";
import { plist } from "../bridge/service.mjs";
const request = fetch;
function dir(t) {
  const root = mkdtempSync(join(tmpdir(), "kettu-wx-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
async function local(
  t,
  store,
  account = { key: "local", id: "bot", token: "dummy", cursor: "" },
) {
  const server = bridge(account, () => {}, store);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return (path, body = {}) =>
    request("http://127.0.0.1:" + server.address().port + path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { authorization: "Bearer local" },
    });
}
const message = {
  message_id: "111",
  from_user_id: "friend",
  message_type: 1,
  context_token: "ctx",
  item_list: [{ text_item: { text: "hello" } }],
};
test("状态加密、完整性和账号隔离", (t) => {
  const root = dir(t),
    key = randomBytes(32),
    s = vault(root, key, "a");
  s.data.contexts = [["friend", "sensitive-value"]];
  s.flush();
  assert(
    !readFileSync(join(root, readdirSync(root)[0])).includes("sensitive-value"),
  );
  assert.throws(() => vault(root, randomBytes(32), "a"));
  assert.deepEqual(vault(root, key, "b").data, {});
  assert.deepEqual(vault(root, key, "a").data, s.data);
});
test("限流退避，授权错误不重试", async () => {
  const pauses = [];
  await retry(
    () => {
      if (pauses.length < 2) throw { code: -2 };
    },
    (ms) => pauses.push(ms),
  );
  assert.deepEqual(pauses, [1500, 3000]);
  await assert.rejects(
    retry(
      () => {
        throw { code: -14 };
      },
      (ms) => pauses.push(ms),
    ),
  );
  assert.equal(pauses.length, 2);
});
test("失败重试复用 client_id，同一对话串行", async () => {
  const ids = [],
    s = { data: {}, flush() {} },
    run = journal(s);
  await Promise.all([
    run("a", "one", (part) =>
      part(0, (id) => {
        ids.push(id);
        if (ids.length === 1) throw { transient: true };
      }),
    ),
    run("a", "two", (part) => part(0, (id) => ids.push(id))),
  ]);
  assert.equal(ids.length, 3);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});
test("桥接重启后恢复上下文，只重发失败段", async (t) => {
  const root = dir(t),
    key = randomBytes(32),
    store = () => vault(root, key, "id");
  const log = [];
  t.mock.method(globalThis, "fetch", async (u, o) => {
    if (u.pathname.endsWith("getupdates"))
      return Response.json({ msgs: [message] });
    const msg = JSON.parse(o.body).msg;
    log.push(msg);
    return Response.json(log.length === 2 ? { errcode: -99 } : { ret: 0 });
  });
  const first = await local(t, store());
  await first("/poll");
  const data = { user: "friend", id: "111", body: "x".repeat(3100) };
  assert.equal((await first("/text", data)).status, 502);
  const second = await local(t, store());
  assert.equal((await second("/text", data)).status, 200);
  assert.equal(log.length, 3);
  assert.equal(log[2].context_token, "ctx");
  assert.equal(log[2].client_id, log[1].client_id);
  assert.equal(log[2].item_list[0].text_item.text.length, 100);
});
test("模拟轮询失效时管理页不再报告在线", async (t) => {
  const call = await local(t);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ errcode: -14 }),
  );
  assert.equal((await call("/poll")).status, 401);
  assert.equal((await call("/identity")).status, 401);
  const state = await (await call("/manage")).json();
  assert.equal(state.expired, true);
  assert.equal(state.online, false);
});
test("群聊默认禁用，移出白名单后禁止回复", async (t) => {
  const group = { ...message, room_id: "room" };
  assert.equal(parseMessage(group, new Map()), undefined);
  const call = await local(t);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ msgs: [group] }),
  );
  await call("/manage", { action: "save", groups: "room" });
  const { rows } = await (await call("/poll")).json();
  assert.equal(rows[0].sender, "friend");
  assert.equal(rows[0].user, "room");
  assert.equal(rows[0].group, true);
  await call("/manage", { action: "save", groups: "" });
  assert.equal(
    (await call("/text", { user: "room", id: "111", body: "no" })).status,
    403,
  );
});
test("用消息 ID 补齐引用附件，引用不能跨会话取回", () => {
  const history = new Map([
    [
      '["friend","123"]',
      { text: "old", files: [{ image_item: { media: {} } }] },
    ],
  ]);
  const m = {
    ...message,
    item_list: [
      { ref_msg: { svr_id: "123" }, text_item: { text: "read this" } },
      { file_item: { file_name: "a.pdf", media: {} } },
    ],
  };
  const row = parseMessage(m, new Map(), history);
  assert.equal(row.text, "read this");
  assert.equal(row.quoted.text, "old");
  assert.equal(row.media.length, 2);
  assert.equal(
    parseMessage({ ...m, from_user_id: "other" }, new Map(), history).media
      .length,
    1,
  );
});
test("文件头识别和远程图片白名单", async () => {
  assert.equal(imageType(Buffer.from("RIFF1234WEBP")), "webp");
  assert.equal(imageType(Buffer.from("GIF89a")), "gif");
  assert.equal(imageType(Buffer.from("89504e470d0a1a0a", "hex")), "png");
  await assert.rejects(remote("https://127.0.0.1/img", ["127.0.0.1"]));
  await assert.rejects(remote("https://unlisted.example/image", []));
  await assert.rejects(remote("https://localhost/img", ["localhost"]));
});
test("超长报告完整保留，普通网址不会从中间断开", async () => {
  const body = "中文内容".repeat(2000);
  const units = await compose({ body }, { reports: true });
  assert.equal(units[1].name, "报告.md");
  assert.equal(units[1].bytes.toString(), body);
  const url = "https://example.com/abc";
  assert.equal(chunks("x".repeat(2990) + " " + url).at(-1), url);
  assert.deepEqual(await compose({ body: "**abc**" }, { plain: true }), [
    { text: "**abc**" },
  ]);
});
test("消息格式保存校验模式并兼容旧版 plain", async (t) => {
  const store = { data: {}, flush() {} };
  const call = await local(t, store);
  assert.equal(
    (await call("/manage", { action: "save", mode: "unsupported" })).status,
    400,
  );
  const markdown = await (
    await call("/manage", { action: "save", mode: "markdown", render: true })
  ).json();
  assert.equal(markdown.prefs.mode, "markdown");
  assert.equal(markdown.prefs.plain, false);
  assert.equal(markdown.prefs.render, true);
  assert.equal(store.data.prefs.mode, "markdown");
  const raw = await (
    await call("/manage", { action: "save", plain: true })
  ).json();
  assert.equal(raw.prefs.mode, "raw");
  assert.equal(raw.prefs.plain, true);
  const compat = await (
    await call("/manage", { action: "save", plain: false })
  ).json();
  assert.equal(compat.prefs.mode, "compat");
  assert.equal(compat.prefs.plain, false);
});
test("扫码管理生成 PNG 并拒绝换绑另一个账号", async () => {
  const manage = manager(
    { id: "one", key: "local" },
    () => assert.fail(),
    async (show) => {
      await show("local-test");
      return { id: "two" };
    },
  );
  await manage({ action: "login" });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal((await manage({})).phase, "mismatch");
});
test("Kettu 原生页展示扫码和偏好，不显示凭据", async () => {
  const url = "http://127.0.0.1:8787";
  const calls = [];
  const plugin = loadPlugin(process.cwd(), {
    settings: { bridgeUrl: url },
    secrets: { bridgeKey: "private-test" },
    fetch: (r) => {
      calls.push(r);
      return {
        status: 200,
        body: JSON.stringify({
          phase: "scan",
          image: "data:image/png;base64,QUJD",
          prefs: { groups: [], hosts: [] },
        }),
      };
    },
  });
  const req = { view: "manage", params: {}, locale: "zh-CN" };
  const page = await plugin.hook("view.data", req);
  assert(page.blocks.some((b) => b.type === "image"));
  assert(!JSON.stringify(page).includes("private-test"));
  await plugin.hook("view.action", {
    ...req,
    action: "save",
    values: { groups: "abc" },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, url + "/manage");
});
test("后台启动文件只传端口，不传密钥", () => {
  assert.match(plist(8788), /WEIXIN_PORT/);
  assert.throws(() => plist("8000"));
  assert.doesNotMatch(plist(8787), /token|secret|password/i);
});
test("PNG 渲染与失败回退", { skip: !process.env.TEST_CHROME }, async () => {
  for (const [type, src] of [
    ["table", "|名称|价格|\n|---|---|\n|苹果|3|"],
    ["math", "x^2"],
    ["mermaid", "flowchart LR\nA-->B"],
  ]) {
    const { bytes } = await render(type, src);
    assert.equal(imageType(bytes), "png");
  }
  const fallback = await compose(
    { body: "~~~mermaid\nclick A\n~~~" },
    { render: true },
  );
  assert.match(fallback[0].text, /click A/);
});
test("私聊上下文失效时使用同一消息 ID 再发一次，清除旧凭据", async (t) => {
  const log = [];
  const call = await local(t);
  t.mock.method(globalThis, "fetch", async (u, o) => {
    if (u.pathname.endsWith("getupdates"))
      return Response.json({ msgs: [message] });
    log.push(JSON.parse(o.body).msg);
    return Response.json(log.length === 1 ? { errcode: -14 } : { ret: 0 });
  });
  await call("/poll");
  for (const body of ["first", "second"])
    assert.equal(
      (await call("/text", { user: "friend", id: "111", body })).status,
      200,
    );
  assert.deepEqual(
    log.map((row) => row.context_token),
    ["ctx", undefined, undefined],
  );
  assert.equal(log[0].client_id, log[1].client_id);
});
test("回复文本、图片和文档按顺序传到同一桥接端口", async () => {
  const url = "http://127.0.0.1:8789",
    requests = [];
  const plugin = loadPlugin(process.cwd(), {
    credentials: { c: { url, key: "demo" } },
    fetch: (r) => {
      requests.push(r);
      return { status: 200, body: "{}" };
    },
  });
  await plugin.hook("botChannel.reply", {
    channel: "weixin-plus",
    connection: "c",
    chatId: "a",
    messageId: "1",
    payload: {
      body: "看看",
      files: [
        { name: "图片.png", bytes: "image", kind: "image" },
        { name: "文档.pdf", bytes: "pdf" },
      ],
    },
  });
  assert.deepEqual(
    requests.map((r) => r.url),
    [url + "/text", url + "/send", url + "/send"],
  );
  assert.deepEqual(
    requests.slice(1).map((r) => r.upload.bytes.toString()),
    ["image", "pdf"],
  );
});
test("大批量消息分多页交给宿主，未确认前沿用原游标", async (t) => {
  const a = { id: "bot", key: "local", cursor: "start" };
  const call = await local(t, undefined, a);
  const cursors = [];
  t.mock.method(globalThis, "fetch", async (u, o) => {
    cursors.push(JSON.parse(o.body).get_updates_buf);
    return Response.json({
      get_updates_buf: "next",
      msgs: [1, 2, 3].map((message_id) => ({
        ...message,
        message_id,
        item_list: [{ text_item: { text: "字".repeat(32000) } }],
      })),
    });
  });
  const first = await (await call("/poll")).json();
  const second = await (await call("/poll", { ack: first.id })).json();
  assert.equal(first.rows.length + second.rows.length, 3);
  assert.deepEqual(cursors, ["start"]);
  await call("/poll", { ack: second.id });
  assert.deepEqual(cursors, ["start", "next"]);
});
test("关掉进度后仍发送最终答复", async (t) => {
  const call = await local(t),
    log = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url.pathname.endsWith("getupdates"))
      return Response.json({ msgs: [message] });
    log.push(JSON.parse(opts.body).msg.item_list[0].text_item.text);
    return Response.json({});
  });
  await call("/manage", { action: "save", progress: false, typing: false });
  await call("/poll");
  for (const status of ["accepted", "running", "done"])
    await call("/text", { user: "friend", status, body: status });
  assert.deepEqual(log, ["done"]);
});
test("图文只合并同一私聊的连续图片和说明，保留顺序与指令边界", () => {
  const photo = (id, time) => ({
    id,
    time,
    user: "me",
    text: "",
    media: [{ image: true, id }],
  });
  const text = (user, text, time) => ({
    user,
    time,
    text,
    media: [],
    id: "caption",
  });
  const rows = combine([
    photo("1", 100),
    photo("2", 300),
    text("me", "说明", 500),
    photo("3", 600),
    text("you", "other", 700),
    photo("4", 800),
    text("me", "/start", 900),
    photo("5", 1000),
    text("me", "late", 5000),
  ]);
  assert.equal(rows.length, 7);
  assert.deepEqual(
    rows[0].media.map((f) => f.id),
    ["1", "2"],
  );
  assert.equal(rows[0].text, "说明");
});
