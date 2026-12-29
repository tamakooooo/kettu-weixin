import { storage } from "./platform.mjs";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import qr from "qrcode-terminal";
import QRCode from "qrcode";
import { bridge } from "./server.mjs";
import { login } from "./weixin.mjs";

export function manager(account, save, auth = login) {
  let phase = "idle",
    image = "",
    verify;
  async function bind() {
    phase = "loading";
    try {
      const next = await auth(
        async (value) => {
          image = await QRCode.toDataURL(value, { width: 320 });
          phase = "scan";
        },
        () =>
          new Promise((resolve, reject) => {
            phase = "verify";
            image = "";
            const timer = setTimeout(() => {
              verify = null;
              reject(Error("超时"));
            }, 120000);
            verify = (code) => {
              clearTimeout(timer);
              verify = null;
              phase = "loading";
              resolve(code);
            };
          }),
      );
      if (account.id && next.id !== account.id) {
        phase = "mismatch";
        return;
      }
      const updated = {
        ...next,
        key: account.key,
        cursor: account.cursor || "",
      };
      save(updated);
      Object.assign(account, updated);
      phase = "ready";
    } catch {
      phase = "failed";
    } finally {
      image = "";
    }
  }
  return async (t) => {
    if (t.action === "login" && !["verify", "loading", "scan"].includes(phase))
      void bind();
    if (t.action === "verify" && verify && /^\d{4,10}$/.test(t.code))
      verify(t.code);
    const ready = phase === "ready";
    if (ready) phase = "idle";
    return { phase, image, ready };
  };
}
export async function start() {
  const port = Number(process.env.WEIXIN_PORT || 8787);
  if (!Number.isInteger(port) || port < 8787 || port > 8799)
    throw Error("端口范围 8787–8799");
  const profile = port === 8787 ? "default" : "port-" + port;
  const credentials = await storage(profile);
  const save = credentials.save;
  let a = credentials.account;
  if (!a && process.argv.includes("--setup")) {
    a = { key: randomBytes(32).toString("hex"), cursor: "" };
    save(a);
  }
  if (process.argv.includes("--background") && !a) throw Error("请先配置");
  if (
    !a ||
    (!a.token &&
      !process.argv.includes("--setup") &&
      !process.argv.includes("--background")) ||
    process.argv.includes("--login")
  ) {
    const next = await login(
      (value) => qr.generate(value, { small: true }),
      async () => {
        const prompt = createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        try {
          return (await prompt.question("请在本机输入微信验证码：")).trim();
        } finally {
          prompt.close();
        }
      },
    );
    if (a?.id && a.id !== next.id) throw Error("切换账号请使用新端口");
    a = { ...next, key: a?.key || next.key, cursor: a?.cursor || "" };
    save(a);
  }
  const store = credentials.state(a);
  if (process.argv.includes("--check-storage")) {
    if (!a) throw Error("未初始化");
    return;
  }
  const server = bridge(a, save, store, manager(a, save));
  server.on("error", () => {
    console.error("端口不可用，请先停止旧进程");
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", () => {
    console.log("微信桥接服务 http://127.0.0.1:" + port);
    if (process.stdout.isTTY && !process.argv.includes("--background"))
      console.log("仅填写到本机 Kettu，请勿分享：", a.key);
  });
}
