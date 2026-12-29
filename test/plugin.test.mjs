import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadPlugin } from "@kettuai/plugin-api/testing";
import { bridge } from "../bridge/server.mjs";
import { format, chunks } from "../bridge/format.mjs";
import {
  parseMessage,
  login,
  upload,
  decrypt,
  trusted,
  clean,
  max,
} from "../bridge/weixin.mjs";
import { once } from "node:events";

const url = "http://127.0.0.1:8787";
test("Kettu 渠道测试与主动消息", async () => {
  const calls = [];
  const p = loadPlugin(process.cwd(), {
    credentials: { c: { url, key: "secret" } },
    fetch: (req) => {
      calls.push(req);
      return {
        status: 200,
        body: JSON.stringify({ id: "wx", label: "Weixin" }),
      };
    },
  });
  assert.equal(
    (
      await p.hook("botChannel.test", {
        channel: "weixin-plus",
        connection: { id: "c" },
      })
    ).ok,
    true,
  );
  assert.equal(
    (
      await p.hook("botChannel.send", {
        channel: "weixin-plus",
        connection: "c",
        isDirect: true,
        chatId: "u",
        payload: { body: "你好" },
      })
    ).ok,
    true,
  );
  assert.equal(calls[1].url, url + "/text");
});
test("代码、链接、待办和表格", () => {
  const msg = format(
    "# 项目\n- [x] **完成**\n[链接](https://example.com)\n|列|值|\n|---|---|\n|甲|7|\n~~~js\n  a ** b\n~~~",
  );
  assert.equal(
    msg,
    "【项目】\n☑ 完成\n链接 https://example.com\n列：甲  ·  值：7\n【代码 · js】\n  a ** b",
  );
});
test("中文和 emoji 按字节拆分", () => {
  const text = "🐱消息\n".repeat(1800),
    arr = chunks(text);
  assert.equal(arr.join(""), text);
  assert.ok(arr.every((s) => Buffer.byteLength(s) <= 3000 && !s.includes("�")));
});
test("拒绝非微信域名、路径穿越和超限文件", async () => {
  assert.throws(() => trusted("https://cdn.weixin.qq.com.example.org"));
  assert.throws(() => trusted("http://cdn.weixin.qq.com"));
  assert.equal(clean("../文件.pdf"), "文件.pdf");
  await assert.rejects(upload({}, {}, Buffer.alloc(max + 1)));
});
test("引用、语音转写和图片，过滤群与机器人", () => {
  const m = {
    message_type: 1,
    message_id: "1",
    from_user_id: "u",
    item_list: [
      { voice_item: { text: "测试" }, ref_msg: { title: "引用" } },
      { image_item: { media: {} } },
    ],
  };
  const r = parseMessage(m, new Map());
  assert.equal(r.text, "测试");
  assert.equal(r.quoted.text, "引用");
  assert.equal(r.media.length, 1);
  assert.equal(parseMessage({ ...m, group_id: "g" }), undefined);
  assert.equal(parseMessage({ ...m, message_type: 2 }), undefined);
});
test("扫码授权和身份", async (t) => {
  const responses = [
    { qrcode: "test", qrcode_img_content: "local" },
    { status: "confirmed", bot_token: "fake", ilink_bot_id: "wx" },
  ];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(responses.shift()),
  );
  assert.equal((await login((s) => assert.equal(s, "local"))).id, "wx");
});
for (const [kind, name, field] of [
  ["image", "a.png", "image_item"],
  ["file", "数据.pdf", "file_item"],
  ["file", "a.mp4", "video_item"],
]) {
  test(name + " 上传加密与还原", async (t) => {
    let ciphertext, msg;
    t.mock.method(globalThis, "fetch", async (u, o) => {
      if (u.pathname.endsWith("getuploadurl"))
        return Response.json({ upload_param: "test" });
      if (u.pathname.endsWith("/upload")) {
        ciphertext = o.body;
        return new Response("", { headers: { "x-encrypted-param": "p" } });
      }
      msg = JSON.parse(o.body).msg;
      return Response.json({ ret: 0 });
    });
    const b = Buffer.from("测试内容");
    await upload({}, { user: "u", kind, name, context: "ctx" }, b);
    assert.equal(msg.context_token, "ctx");
    assert.notDeepEqual(ciphertext, b);
    assert.deepEqual(decrypt(ciphertext, msg.item_list[0][field]), b);
  });
}
test("本机鉴权、精确消息 ID、未确认重投和游标持久化", async (t) => {
  const request = fetch;
  let saved;
  const server = bridge(
    { key: "dummy", id: "bot", cursor: "" },
    (a) => (saved = a),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const poll = (ack, key = "dummy") =>
    request("http://127.0.0.1:" + server.address().port + "/poll", {
      method: "POST",
      headers: { authorization: "Bearer " + key },
      body: JSON.stringify({ ack }),
    });
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        '{"get_updates_buf":"cursor","msgs":[{"message_id":1234567890123456789,"message_type":1,"from_user_id":"u","item_list":[{"text_item":{"text":"hi"}}]}]}',
      ),
  );
  assert.equal((await poll("", "bad")).status, 403);
  const batch = await (await poll("")).json();
  assert.equal(batch.rows[0].id, "1234567890123456789");
  assert.deepEqual(await (await poll("")).json(), batch);
  assert.equal(saved, undefined);
  await poll(batch.id);
  assert.equal(saved.cursor, "cursor");
});

test("插件清单使用统一品牌，不再向侧边栏添加重复入口", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../plugin.json", import.meta.url), "utf8"),
  );
  const ext = manifest.extensions["sh.kettu"];
  assert.equal(manifest.displayName, "微信增强 · Weixin Plus");
  assert.deepEqual(ext.title, { en: "Weixin Plus", "zh-CN": "微信增强" });
  assert.equal(ext.botChannels[0].id, "weixin-plus");
  assert.equal(ext.botChannels[0].title["zh-CN"], "微信增强");
  assert.equal(ext.botChannels[0].shortLabel, "WX+");
  assert.equal(ext.slots, undefined);
  const view = ext.views.find((v) => v.id === "manage");
  assert.equal(view.page, true);
  assert.equal(view.title["zh-CN"], "微信增强");
});
test("插件页有运行中的连接时直接显示状态，无需先点切换", async () => {
  const calls = [];
  const url = "http://127.0.0.1:8787";
  const p = loadPlugin(process.cwd(), {
    credentials: { c1: { url, key: "secret" } },
    fetch: (req) => {
      calls.push(req);
      if (req.url.endsWith("/identity"))
        return { status: 200, body: JSON.stringify({ id: "wx", label: "微信 wx" }) };
      if (req.url.endsWith("/poll"))
        return { status: 200, body: JSON.stringify({ id: "", rows: [] }) };
      if (req.url.endsWith("/manage"))
        return {
          status: 200,
          body: JSON.stringify({
            phase: "done",
            online: true,
            account: "wx",
            prefs: { groups: [], hosts: [] },
          }),
        };
      throw Error("unexpected " + req.url);
    },
  });
  await p.hook("botChannel.start", {
    connection: { id: "c1", botName: "测试 Bot" },
  });
  try {
    const page = await p.hook("view.data", {
      view: "manage",
      params: {},
      locale: "zh-CN",
    });
    const account = page.blocks.find((b) => b.type === "form" && b.id === "account");
    assert.equal(account.fields[0].value, "c1");
    const status = page.blocks.find((b) => b.type === "notice");
    assert.equal(status.tone, "success");
    assert.match(status.title, /微信在线/);
    const manage = calls.find((c) => c.url === url + "/manage");
    assert.ok(manage);
    const body =
      typeof manage.body === "string" ? JSON.parse(manage.body) : manage.body;
    assert.deepEqual(body, { action: "status" });
  } finally {
    await p.hook("botChannel.stop", { connection: "c1" });
  }
});
