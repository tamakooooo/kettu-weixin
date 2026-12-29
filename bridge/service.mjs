import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function plist(port) {
  if (!/^87(?:8[7-9]|9\d)$/.test(port))
    throw Error("请使用 8787 到 8799 的端口");
  const encode = (s) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const server = fileURLToPath(new URL("./server.mjs", import.meta.url));
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
    "<key>Label</key><string>sh.kettu.weixin." +
    port +
    "</string>" +
    "<key>ProgramArguments</key><array><string>" +
    encode(process.execPath) +
    "</string><string>" +
    encode(server) +
    "</string><string>--background</string></array>" +
    "<key>EnvironmentVariables</key><dict><key>WEIXIN_PORT</key><string>" +
    port +
    "</string></dict>" +
    "<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>30</integer></dict></plist>"
  );
}
async function service() {
  if (process.platform !== "darwin") throw Error("仅支持 macOS");
  const { Entry } = await import("@napi-rs/keyring");
  const port = process.env.WEIXIN_PORT || "8787",
    xml = plist(port);
  const domain = "gui/" + process.getuid();
  const dir = join(homedir(), "Library", "LaunchAgents");
  const file = join(dir, "sh.kettu.weixin." + port + ".plist");
  const ctl = (...args) =>
    execFileSync("/bin/launchctl", args, { stdio: "ignore" });
  if (process.argv.includes("--stop")) {
    if (
      !readFileSync(file, "utf8").includes(
        "<string>sh.kettu.weixin." + port + "</string>",
      )
    )
      throw Error();
    try {
      ctl("bootout", domain, file);
    } catch {
      let loaded = false;
      try {
        ctl("print", domain + "/sh.kettu.weixin." + port);
        loaded = true;
      } catch {}
      if (loaded) throw Error();
    }
    unlinkSync(file);
    console.log("已停止后台服务并取消登录自启，保留账号。");
    return;
  }
  if (
    !new Entry(
      "sh.kettu.weixin",
      port === "8787" ? "default" : "port-" + port,
    ).getPassword()
  ) {
    console.error("请先运行「配置微信.command」并完成设置。");
    process.exitCode = 1;
    return;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, xml, { flag: "wx", mode: 0o600 });
  try {
    ctl("bootstrap", domain, file);
  } catch (e) {
    unlinkSync(file);
    throw e;
  }
  console.log("已注册本机微信服务，登录 Mac 后自动启动。请在 Kettu 检查连接。");
}
if (import.meta.main)
  try {
    await service();
  } catch {
    console.error(
      "操作失败，请检查端口、系统登录项和服务状态。如需更新，请先停用旧版。",
    );
    process.exitCode = 1;
  }
