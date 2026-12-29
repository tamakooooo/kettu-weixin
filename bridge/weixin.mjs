import {
  randomBytes,
  randomUUID,
  createHash,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
export const max = 10 * 1024 * 1024;
const home = "https://ilinkai.weixin.qq.com";
const cdn = "https://novac2c.cdn.weixin.qq.com/c2c";
export function trusted(raw) {
  const u = new URL(raw);
  if (
    u.protocol !== "https:" ||
    !u.hostname.endsWith(".weixin.qq.com") ||
    u.port ||
    u.username ||
    u.password
  )
    throw Error("不支持的微信域名");
  return u;
}
export async function read(stream, limit = max) {
  const chunks = [];
  let n = 0;
  for await (const chunk of stream) {
    if ((n += chunk.length) > limit) throw Error("内容过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export async function api(account, path, data, timeout) {
  const headers = {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": String(0x02040a),
  };
  if (data)
    Object.assign(headers, {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": Buffer.from(
        String(randomBytes(4).readUInt32BE()),
      ).toString("base64"),
    });
  if (account.token) headers.Authorization = "Bearer " + account.token;
  const res = await fetch(
    trusted(new URL("/ilink/bot/" + path, account.base || home)),
    {
      method: data ? "POST" : "GET",
      headers,
      body:
        data &&
        JSON.stringify({
          ...data,
          base_info: { channel_version: "2.4.10", bot_agent: "Kettu" },
        }),
      signal: AbortSignal.timeout(
        timeout ??
          (path === "getupdates" || path.startsWith("get_qrcode_status")
            ? 40000
            : 12000),
      ),
      redirect: "error",
    },
  );
  if (!res.ok)
    throw Object.assign(Error("微信 HTTP " + res.status), { code: res.status });
  const result = JSON.parse(await res.text(), (k, v, ctx) =>
    ["message_id", "svr_id", "msg_id"].includes(k) && typeof v === "number"
      ? ctx.source
      : v,
  );
  if (result.ret || result.errcode)
    throw Object.assign(
      Error("微信错误 " + Number(result.errcode || result.ret)),
      { code: Number(result.errcode || result.ret) },
    );
  return result;
}
export async function login(show, ask) {
  for (let round = 0; round < 3; round++) {
    const a = {};
    const qr = await api(a, "get_bot_qrcode?bot_type=3", {
      local_token_list: [],
    });
    if (!qr.qrcode || !qr.qrcode_img_content) throw Error("未获取到二维码");
    await show(qr.qrcode_img_content);
    let code = "";
    const until = Date.now() + 240000;
    while (Date.now() < until) {
      let s;
      try {
        s = await api(
          a,
          "get_qrcode_status?qrcode=" + encodeURIComponent(qr.qrcode) + code,
        );
      } catch (e) {
        if (e.name === "TimeoutError") continue;
        throw e;
      }
      code = "";
      if (s.status === "expired") break;
      if (s.status === "scaned_but_redirect")
        a.base = trusted("https://" + s.redirect_host).origin;
      if (s.status === "need_verifycode")
        code = "&verify_code=" + encodeURIComponent(await ask());
      if (["binded_redirect", "verify_code_blocked"].includes(s.status))
        throw Error("请在微信检查绑定或验证状态");
      if (s.status === "confirmed") {
        if (!s.bot_token || !s.ilink_bot_id)
          throw Error("微信没有返回有效凭据");
        return {
          token: s.bot_token,
          id: s.ilink_bot_id,
          base: trusted(s.baseurl || a.base || home).origin,
          key: randomBytes(32).toString("hex"),
          cursor: "",
        };
      }
      await delay(1000);
    }
  }
  throw Error("扫码超时");
}
export async function send(a, t, item) {
  const request = {
    msg: {
      from_user_id: "",
      to_user_id: t.user,
      client_id: t.clientId || randomUUID(),
      message_type: 2,
      message_state: 2,
      item_list: [item],
      context_token: t.context || undefined,
    },
  };
  try {
    return await api(a, "sendmessage", request);
  } catch (error) {
    // Only a rejected reply context can be retried without it. Poll authorization is separate.
    if (error.code !== -14 || !t.context || t.group) throw error;
    delete request.msg.context_token;
    const result = await api(a, "sendmessage", request);
    t.discard?.(t.context);
    return result;
  }
}
export function clean(name) {
  return (
    String(name || "file.bin")
      .split(/[\\/]/)
      .pop()
      .replace(/[\x00-\x1f\x7f:\u202a-\u202e]/g, "_")
      .replace(/^\.+/, "")
      .slice(-150) || "file.bin"
  );
}
export function parseMessage(
  m,
  media,
  history = new Map(),
  groups = [],
  account = "",
) {
  const room =
    m.group_id ||
    m.room_id ||
    m.chat_room_id ||
    (m.msg_type === 1 && account && m.to_user_id !== account
      ? m.to_user_id
      : null);
  if (room && !groups.includes(room)) return;
  const chat = room || m.from_user_id;
  if (
    typeof chat !== "string" ||
    typeof m.from_user_id !== "string" ||
    chat.length > 256 ||
    /[\r\n]/.test(chat) ||
    !Array.isArray(m.item_list)
  )
    return;
  if (
    m.message_type !== 1 ||
    m.from_user_id === account ||
    !m.from_user_id ||
    !m.message_id
  )
    return;
  const row = {
    id: String(m.message_id),
    user: chat,
    sender: m.from_user_id,
    group: !!room,
    text: "",
    media: [],
  };
  const items = [];
  for (const item of m.item_list || []) {
    const ref = item.ref_msg;
    if (ref) {
      const id = ref.message_item?.msg_id || ref.svr_id;
      const old = id && history.get(JSON.stringify([chat, String(id)]));
      const original = ref.message_item;
      const quote =
        original?.text_item?.text || ref.title || old?.text || "原消息暂不可用";
      row.quoted = { authorLabel: "微信引用", text: quote.slice(0, 3000) };
      const attached =
        original?.image_item ||
        original?.file_item ||
        original?.video_item ||
        original?.voice_item;
      if (attached?.media)
        items.push({
          ...original,
          text_item: undefined,
          voice_item: original.voice_item
            ? { ...original.voice_item, text: undefined }
            : undefined,
        });
      else if (old?.files)
        items.push(
          ...old.files.map((f) => ({
            ...f,
            text_item: undefined,
            voice_item: f.voice_item
              ? { ...f.voice_item, text: undefined }
              : undefined,
          })),
        );
    }
    items.push(item);
  }
  for (const item of items) {
    const text = item.text_item?.text || item.voice_item?.text;
    if (text) row.text += (row.text ? "\n" : "") + text;
    const f =
      item.image_item || item.file_item || item.video_item || item.voice_item;
    if (!f?.media) continue;
    if (row.media.length >= 5) {
      row.text += "\n[超过 5 个附件，已略过]";
      continue;
    }
    const ext =
      { 5: "amr", 6: "silk", 7: "mp3", 8: "ogg" }[f.encode_type] || "bin";
    const id = randomUUID();
    const name = clean(
      f.file_name ||
        (item.image_item
          ? "photo.jpg"
          : item.video_item
            ? "video.mp4"
            : "voice." + ext),
    );
    media.set(id, f);
    row.media.push({ id, name, image: !!item.image_item });
  }
  if (row.text || row.media.length) return row;
}
export function decrypt(bytes, f) {
  const raw = Buffer.from(f.media.aes_key || "", "base64");
  const key = f.aeskey
    ? Buffer.from(f.aeskey, "hex")
    : raw.length === 16
      ? raw
      : Buffer.from(raw.toString(), "hex");
  if (!key.length && !f.media.aes_key && !f.aeskey) return bytes;
  const cipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(bytes), cipher.final()]);
}
export async function download(f) {
  const p = f.media.encrypt_query_param;
  if (!p && !f.media.full_url) throw Error("附件地址无效");
  const url =
    f.media.full_url ||
    cdn + "/download?encrypted_query_param=" + encodeURIComponent(p);
  const r = await fetch(trusted(url), {
    redirect: "error",
    signal: AbortSignal.timeout(25000),
  });
  if (!r.ok) throw Object.assign(Error("附件下载失败"), { code: r.status });
  const b = decrypt(await read(r.body, max + 16), f);
  if (!b.length || b.length > max) throw Error("附件大小无效");
  return b;
}
export async function upload(a, t, b) {
  if (!b.length || b.length > max) throw Error("附件大小无效");
  const key = randomBytes(16),
    filekey = randomBytes(16).toString("hex");
  const cipher = createCipheriv("aes-128-ecb", key, null);
  const body = Buffer.concat([cipher.update(b), cipher.final()]);
  const image = t.kind === "image",
    video = !image && /\.mp4$/i.test(t.name);
  const info = await api(a, "getuploadurl", {
    filekey,
    media_type: image ? 1 : video ? 2 : 3,
    to_user_id: t.user,
    rawsize: b.length,
    rawfilemd5: createHash("md5").update(b).digest("hex"),
    filesize: body.length,
    no_need_thumb: true,
    aeskey: key.toString("hex"),
  });
  if (!info.upload_full_url && !info.upload_param) throw Error("上传地址缺失");
  const url =
    info.upload_full_url ||
    cdn +
      "/upload?encrypted_query_param=" +
      encodeURIComponent(info.upload_param) +
      "&filekey=" +
      filekey;
  const r = await fetch(trusted(url), {
    method: "POST",
    body,
    headers: { "Content-Type": "application/octet-stream" },
    redirect: "error",
    signal: AbortSignal.timeout(25000),
  });
  const p = r.headers.get("x-encrypted-param");
  if (!r.ok || !p) throw Object.assign(Error("上传失败"), { code: r.status });
  const media = {
    encrypt_query_param: p,
    aes_key: Buffer.from(key.toString("hex")).toString("base64"),
    encrypt_type: 1,
  };
  const item = image
    ? { type: 2, image_item: { media, mid_size: body.length } }
    : video
      ? { type: 5, video_item: { media, video_size: body.length } }
      : {
          type: 4,
          file_item: {
            media,
            file_name: clean(t.name),
            len: String(b.length),
          },
        };
  const result = await send(a, t, item);
  return { ...result, attachment: item };
}
export function imageType(b) {
  if (b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (b.subarray(0, 3).toString("hex") === "ffd8ff") return "jpg";
  if (/^GIF8[79]a/.test(b.toString("ascii", 0, 6))) return "gif";
  if (
    b.toString("ascii", 0, 4) === "RIFF" &&
    b.toString("ascii", 8, 12) === "WEBP"
  )
    return "webp";
  return "";
}
export async function typing(a, t, status) {
  const { typing_ticket } = await api(a, "getconfig", {
    ilink_user_id: t.user,
    context_token: t.context,
  });
  if (typing_ticket)
    await api(a, "sendtyping", {
      ilink_user_id: t.user,
      typing_ticket,
      status,
    });
}
