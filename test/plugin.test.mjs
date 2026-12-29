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
  assert.equal(manifest.displayName, "微信桥 · Weixin Bridge");
  assert.deepEqual(ext.title, { en: "Weixin Bridge", "zh-CN": "微信桥" });
  assert.equal(ext.botChannels[0].id, "weixin-plus");
  assert.equal(ext.botChannels[0].title["zh-CN"], "微信桥");
  assert.equal(ext.botChannels[0].shortLabel, "WX+");
  assert.equal(ext.slots, undefined);
  const view = ext.views.find((v) => v.id === "manage");
  assert.equal(view.page, true);
  assert.equal(view.title["zh-CN"], "微信桥");
  assert.ok(ext.permissions.includes("process.run"));
  assert.equal(
    ext.settings.find((item) => item.key === "bridgeKey").title["zh-CN"],
    "高级 · 桥接密钥",
  );
});
test("渠道地址默认本机，密钥留空只复用同端口的插件设置", async () => {
  const calls = [];
  const p = loadPlugin(process.cwd(), {
    settings: { bridgeUrl: "http://127.0.0.1:8787" },
    secrets: { bridgeKey: "shared-secret" },
    credentials: {
      same: { url: "http://127.0.0.1:8787/" },
      implicit: {},
      other: { url: "http://127.0.0.1:8788" },
      own: { url: "http://127.0.0.1:8788", key: "other-secret" },
    },
    fetch: (req) => {
      calls.push(req);
      return {
        status: 200,
        body: JSON.stringify({ id: "wx", label: "微信 wx" }),
      };
    },
  });
  const test = (id) =>
    p.hook("botChannel.test", { channel: "weixin-plus", connection: { id } });
  const header = (req) => req.headers.Authorization || req.headers.authorization;
  assert.equal((await test("same")).ok, true);
  assert.equal(calls.at(-1).url, "http://127.0.0.1:8787/identity");
  assert.equal(header(calls.at(-1)), "Bearer shared-secret");
  assert.equal((await test("implicit")).ok, true);
  assert.equal(calls.at(-1).url, "http://127.0.0.1:8787/identity");
  assert.equal(header(calls.at(-1)), "Bearer shared-secret");
  assert.equal((await test("other")).ok, false);
  assert.equal(calls.length, 2);
  assert.equal((await test("own")).ok, true);
  assert.equal(calls.at(-1).url, "http://127.0.0.1:8788/identity");
  assert.equal(header(calls.at(-1)), "Bearer other-secret");
});
test("插件页可选择消息格式并提交到桥接", async () => {
  const calls = [];
  const p = loadPlugin(process.cwd(), {
    settings: { bridgeUrl: url },
    secrets: { bridgeKey: "private-test" },
    fetch: (req) => {
      calls.push(req);
      return {
        status: 200,
        body: JSON.stringify({
          phase: "idle",
          online: true,
          account: "wx",
          prefs: { mode: "compat", groups: [], hosts: [] },
        }),
      };
    },
  });
  const req = { view: "manage", params: {}, locale: "zh-CN" };
  const page = await p.hook("view.data", req);
  const form = page.blocks.find((b) => b.type === "form" && b.id === "options");
  const mode = form.fields.find((f) => f.key === "mode");
  assert.deepEqual(
    mode.options.map((o) => o.value),
    ["compat", "markdown", "raw"],
  );
  await p.hook("view.action", {
    ...req,
    action: "save",
    values: { mode: "markdown", render: true },
  });
  const saved = calls
    .filter((c) => c.url === url + "/manage")
    .at(-1);
  const body =
    typeof saved.body === "string" ? JSON.parse(saved.body) : saved.body;
  assert.equal(body.action, "save");
  assert.equal(body.mode, "markdown");
  assert.equal(body.plain, false);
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
test("打开插件页自动启动桥接并直接显示二维码", async () => {
  let origin = "";
  let port = "";
  let phase = "idle";
  let logins = 0;
  let started = false;
  const prefs = { mode: "compat", groups: [], hosts: [] };
  const p = loadPlugin(process.cwd(), {
    fetch: () => {
      throw Error("自动模式不应直接访问网络");
    },
    processRun: (o) => {
      const args = o.args || [];
      const at = args.indexOf("agent");
      const command = args[at + 1];
      if (command === "info")
        return {
          exitCode: 0,
          stdout: JSON.stringify(
            started
              ? {
                  ok: true,
                  url: "http://127.0.0.1:" + o.env.WEIXIN_PORT,
                  key: "auto-secret",
                }
              : { ok: false, reason: "missing" },
          ),
        };
      if (command === "post") {
        const data = JSON.parse(o.input || "{}");
        if (data.action === "login") {
          logins++;
          phase = "scan";
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              phase,
              image: "data:image/png;base64,AA==",
              online: false,
              prefs,
            }),
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            phase,
            image: phase === "scan" ? "data:image/png;base64,AA==" : "",
            online: false,
            expired: false,
            prefs,
          }),
        };
      }
      throw Error("unexpected helper command: " + command);
    },
    processStart: async (program) => {
      started = true;
      port = program.options.env.WEIXIN_PORT;
      origin = "http://127.0.0.1:" + port;
      // Emit before process.start resolves, as a fast local server can.
      await program.output(
        "KETTU_WEIXIN_READY " +
          JSON.stringify({ url: origin, key: "auto-secret" }) +
          "\n",
      );
    },
  });
  const page = await p.hook("view.data", {
    view: "manage",
    params: {},
    locale: "zh-CN",
  });
  assert.equal(logins, 1);
  assert.equal(p.programs.length, 1);
  const launch = p.programs[0].options;
  assert.equal(launch.command, "/bin/sh");
  assert.equal(launch.env?.WEIXIN_AUTO_UNLOCK, "1");
  assert.match(launch.env?.WEIXIN_PORT, /^87(?:8[7-9]|9[0-9])$/);
  assert.equal(launch.env?.WEIXIN_PORT, port);
  assert.equal(p.storage.get("autoPort"), port);
  assert.ok(!JSON.stringify(p.commands).includes("auto-secret"));
  const notice = page.blocks.find((b) => b.type === "notice");
  assert.match(notice.title, /扫码/);
  assert.match(notice.text, /自动配置/);
  assert.match(notice.text, new RegExp("127\\.0\\.0\\.1:" + port));
  const image = page.blocks.find((b) => b.type === "image");
  assert.equal(image.src, "data:image/png;base64,AA==");
  assert.equal(page.refreshSeconds, 5);
  const again = await p.hook("view.data", {
    view: "manage",
    params: {},
    locale: "zh-CN",
  });
  assert.equal(logins, 1);
  assert.equal(p.programs.length, 1);
  assert.match(
    again.blocks.find((b) => b.type === "notice").text,
    new RegExp("127\\.0\\.0\\.1:" + port),
  );
  assert.ok(again.blocks.some((b) => b.type === "image"));
});

test("已保存的自动端口固定复用，渠道默认地址跟随该端口", async () => {
  const origin = "http://127.0.0.1:8791";
  const ports = [];
  const calls = [];
  const p = loadPlugin(process.cwd(), {
    storage: { autoPort: "8791" },
    fetch: () => {
      throw Error("自动模式不应直接访问网络");
    },
    processRun: (o) => {
      ports.push(o.env.WEIXIN_PORT);
      const args = o.args || [];
      const at = args.indexOf("agent");
      const command = args[at + 1];
      if (command === "info")
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, url: origin, key: "auto-secret" }),
        };
      calls.push(JSON.parse(o.input || "{}"));
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "wx",
          label: "Weixin",
          phase: "idle",
          online: true,
          account: "wx",
          prefs: { mode: "compat", groups: [], hosts: [] },
        }),
      };
    },
  });
  const page = await p.hook("view.data", {
    view: "manage",
    params: {},
    locale: "zh-CN",
  });
  assert.equal(p.programs.length, 0);
  assert.ok(ports.length > 0 && ports.every((value) => value === "8791"));
  assert.match(
    page.blocks.find((b) => b.type === "notice").text,
    /127\.0\.0\.1:8791/,
  );
  p.setCredentials("c", { url: "http://127.0.0.1:8787/" });
  const result = await p.hook("botChannel.test", {
    channel: "weixin-plus",
    connection: { id: "c" },
  });
  assert.equal(result.ok, true);
  assert.equal(p.storage.get("autoPort"), "8791");
});

test("首次随机端口被占用时改用下一个空闲端口并保存", async () => {
  const used = [];
  const ports = [];
  let attempts = 0;
  const p = loadPlugin(process.cwd(), {
    fetch: () => {
      throw Error("自动模式不应直接访问网络");
    },
    processRun: (o) => {
      ports.push(o.env.WEIXIN_PORT);
      const args = o.args || [];
      const at = args.indexOf("agent");
      if (args[at + 1] === "info")
        return { exitCode: 0, stdout: JSON.stringify({ ok: false, reason: "missing" }) };
      const data = JSON.parse(o.input || "{}");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          phase: data.action === "login" ? "scan" : "idle",
          image: "data:image/png;base64,AA==",
          prefs: { mode: "compat", groups: [], hosts: [] },
        }),
      };
    },
    processStart: async (program) => {
      attempts++;
      const port = program.options.env.WEIXIN_PORT;
      if (attempts === 1) {
        used.push(port);
        await program.exit(1);
        return;
      }
      await program.output(
        "KETTU_WEIXIN_READY " +
          JSON.stringify({
            url: "http://127.0.0.1:" + port,
            key: "auto-secret",
          }) +
          "\n",
      );
    },
  });
  const page = await p.hook("view.data", {
    view: "manage",
    params: {},
    locale: "zh-CN",
  });
  assert.equal(p.programs.length, 2);
  assert.equal(used.length, 1);
  const finalPort = p.storage.get("autoPort");
  assert.match(finalPort, /^87(?:8[7-9]|9[0-9])$/);
  assert.notEqual(finalPort, used[0]);
  assert.ok(ports.includes(finalPort));
  assert.match(
    page.blocks.find((b) => b.type === "notice").text,
    new RegExp("127\\.0\\.0\\.1:" + finalPort),
  );
});

test("已有本机桥接时直接复用，不重复启动", async () => {
  const origin = "http://127.0.0.1:8787";
  const p = loadPlugin(process.cwd(), {
    fetch: () => {
      throw Error("自动模式不应直接访问网络");
    },
    processRun: (o) => {
      const args = o.args || [];
      const at = args.indexOf("agent");
      const command = args[at + 1];
      if (command === "info")
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, url: origin, key: "auto-secret" }),
        };
      const data = JSON.parse(o.input || "{}");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          phase: data.action === "login" ? "scan" : "idle",
          account: undefined,
          image: "data:image/png;base64,AA==",
          prefs: { mode: "compat", groups: [], hosts: [] },
        }),
      };
    },
  });
  const page = await p.hook("view.data", {
    view: "manage",
    params: {},
    locale: "zh-CN",
  });
  assert.equal(p.programs.length, 0);
  assert.equal(p.storage.get("autoPort"), "8787");
  assert.ok(page.blocks.some((b) => b.type === "image"));
  assert.ok(!JSON.stringify(p.commands).includes("auto-secret"));
});

test("自动启动失败时给出一句说明和刷新按钮", async () => {
  const p = loadPlugin(process.cwd(), {
    fetch: () => {
      throw Error("不应请求");
    },
    processRun: (o) => {
      const args = o.args || [];
      const at = args.indexOf("agent");
      if (args[at + 1] === "info")
        return { exitCode: 0, stdout: JSON.stringify({ ok: false, reason: "missing" }) };
      throw Error("unexpected");
    },
    processStart: async (program) => {
      await program.exit(1);
    },
  });
  const page = await p.hook("view.data", {
    view: "manage",
    params: {},
    locale: "zh-CN",
  });
  const notice = page.blocks.find((b) => b.type === "notice");
  assert.match(notice.title, /无法连接/);
  assert.ok(notice.actions.some((a) => a.id === "refresh"));
});

test("扫码完成后只提示在 Bot 添加默认渠道，不再要求填写密钥", async () => {
  const origin = "http://127.0.0.1:8787";
  const p = loadPlugin(process.cwd(), {
    settings: { bridgeUrl: origin },
    secrets: { bridgeKey: "private-test" },
    fetch: (req) => {
      if (req.url.endsWith("/manage"))
        return {
          status: 200,
          body: JSON.stringify({
            phase: "idle",
            online: false,
            account: "wx",
            prefs: { mode: "compat", groups: [], hosts: [] },
          }),
        };
      throw Error("unexpected " + req.url);
    },
  });
  const page = await p.hook("view.data", {
    view: "manage",
    params: {},
    locale: "zh-CN",
  });
  const next = page.blocks.find(
    (b) => b.type === "notice" && b.title.includes("Bot"),
  );
  assert.ok(next);
  assert.match(next.text, /渠道/);
  assert.match(next.text, /留空/);
  assert.match(next.text, /\/pair/);
});
