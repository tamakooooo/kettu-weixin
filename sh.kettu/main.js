/// <reference types="@kettuai/plugin-api" />
const local = /^http:\/\/127\.0\.0\.1:87(?:8[7-9]|9[0-9])\/?$/,
  channel = "weixin-plus";
/** @param {string} connection */
async function client(connection) {
  const config = await kettu.call("bots.credentials", { channel, connection });
  return connect(config);
}
/** @param {{url:string,key:string}|Record<string,string>} config */
function connect(config) {
  const url = config.url.replace(/\/$/, "");
  if (!local.test(url) || !config.key) throw Error("检查本机地址与密钥");
  const headers = { Authorization: "Bearer " + config.key };
  return {
    url,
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
      if (r.status !== 200)
        throw Error(
          r.status === 401
            ? "微信授权失效，请重新扫码"
            : r.status === 429
              ? "微信限流，请稍后重试"
              : r.status === 409
                ? "微信会话不可用，请先发消息"
                : "微信桥接请求失败 " + r.status,
        );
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
  const url = await kettu.call("settings.get", "bridgeUrl");
  const key = await kettu.call("settings.secret", "bridgeKey");
  if (typeof url !== "string" || !url || !key) throw Error("setup");
  return connect({ url, key });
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
    const s = await c.post("/manage", { action: "status" });
    const waiting = ["scan", "loading", "verify"].includes(s.phase);
    const text =
      s.phase === "failed"
        ? tr("扫码超时或网络异常，请重试", "Login failed. Try again.")
        : s.phase === "mismatch"
          ? tr(
              "账号与原绑定不同，请使用另一个端口",
              "Account mismatch. Use a new port.",
            )
          : s.phase === "loading"
            ? tr("正在请求微信授权…", "Requesting authorization…")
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
      text: c.url + (s.account ? "  ·  " + s.account : ""),
      tone:
        s.expired || ["failed", "mismatch"].includes(s.phase)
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
      const fields = [];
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
          "本机 Chrome 或 Chromium 渲染表格、Mermaid 和公式",
          "Render tables, Mermaid and math in local Chrome",
        ],
        [
          "plain",
          "发送原文，跳过排版和转图",
          "Raw text without formatting or rendering",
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
    blocks.push({
      type: "notice",
      tone: "warning",
      title: setup
        ? tr("连接本机微信服务", "Connect the local bridge")
        : tr("暂时无法连接", "Bridge unavailable"),
      text: setup
        ? tr(
            "在运行 Bot 的电脑启动桥接。Linux 执行 ./linux.sh setup，Mac 双击「配置微信.command」。将地址和密钥填入插件设置中的「首次扫码」，再刷新此页。",
            "Run ./linux.sh setup on Linux or 配置微信.command on Mac on the Bot host. Enter its URL and key in the plugin settings, then refresh.",
          )
        : tr(
            "确认服务已启动，检查本机地址和桥接密钥。",
            "Check the service, URL and key.",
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
      const c = await management(params?.connection ?? "");
      if (action === "verify" && !/^\d{4,10}$/.test(String(values?.code || "")))
        return { error: tr("请检查验证码", "Check verification code") };
      await c.post("/manage", { ...values, action });
    }
    await kettu.call("views.refresh", { view: "manage" });
    return action === "save" ? { notice: tr("已保存", "Saved") } : {};
  } catch {
    return { error: tr("请检查本机微信服务", "Check the local bridge") };
  }
});
