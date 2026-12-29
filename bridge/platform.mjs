import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, isAbsolute } from "node:path";
import { randomBytes, hkdfSync, scryptSync } from "node:crypto";
import { vault } from "./state.mjs";

export function chromiumOptions(
  platform = process.platform,
  env = process.env,
  available = (p) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
) {
  const options = { headless: true, chromiumSandbox: true, timeout: 6000 };
  const custom = env.WEIXIN_CHROMIUM;
  if (custom) {
    if (!isAbsolute(custom) || !available(custom))
      throw Error("WEIXIN_CHROMIUM 不可执行");
    return { ...options, executablePath: custom };
  }
  if (platform === "linux") {
    const path = [
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/snap/bin/chromium",
      "/opt/google/chrome/chrome",
    ].find(available);
    if (!path) throw Error("找不到 Chromium");
    return { ...options, executablePath: path };
  }
  return { ...options, channel: "chrome" };
}

function linuxStateDir(profile, env) {
  const home = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  if (!isAbsolute(home)) throw Error("XDG_STATE_HOME 必须使用绝对路径");
  return join(home, "kettu-weixin", profile);
}

export function linuxAutoKeyPath(profile, env = process.env) {
  const home = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  if (!isAbsolute(home)) throw Error("XDG_CONFIG_HOME 必须使用绝对路径");
  if (!/^[a-z0-9-]+$/i.test(profile)) throw Error("配置名无效");
  return join(home, "kettu-weixin", profile + ".key");
}

/**
 * Unlock key created by the Kettu plugin for a profile it initialized itself.
 * An existing vault without this key is left alone so a manual passphrase is never replaced.
 */
function linuxAutoKey(profile, env) {
  const dir = linuxStateDir(profile, env);
  const path = linuxAutoKeyPath(profile, env);
  let key = "";
  try {
    key = readFileSync(path, "utf8").trim();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (key.length >= 16) return key;
  let hasVault = false;
  try {
    hasVault = readdirSync(dir).some((name) => name.endsWith(".bin"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (hasVault) {
    const locked = Error("该端口已有口令保护的账号");
    // @ts-ignore Node 的错误码
    locked.code = "LOCKED";
    throw locked;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fresh = randomBytes(32).toString("hex");
  try {
    writeFileSync(path, fresh + "\n", { mode: 0o600, flag: "wx" });
    return fresh;
  } catch (e) {
    if (e.code === "EEXIST") {
      const again = readFileSync(path, "utf8").trim();
      if (again.length >= 16) return again;
    }
    throw e;
  }
}

// The deployment secret never lives alongside the encrypted account or in argv.
export function linuxStorage(profile, env = process.env, read = readFileSync) {
  const dir = linuxStateDir(profile, env);
  let pass;
  if (env.WEIXIN_AUTO_UNLOCK === "1") {
    pass = linuxAutoKey(profile, env);
  } else if (env.CREDENTIALS_DIRECTORY) {
    pass = read(join(env.CREDENTIALS_DIRECTORY, "weixin-key"), "utf8");
  } else if (env.WEIXIN_UNLOCK_FD === "3") {
    pass = read(3, "utf8");
  } else throw Error("请使用 linux.sh 或 systemd 凭据启动");
  pass = pass.replace(/\r?\n$/, "");
  if (pass.length < 16) throw Error("解锁口令不足 16 个字符");
  const master = scryptSync(pass, "sh.kettu.weixin/v1/" + profile, 32, {
    N: 65536,
    r: 8,
    p: 1,
    maxmem: 128 * 1024 * 1024,
  });
  const derive = (purpose) =>
    Buffer.from(hkdfSync("sha256", master, profile, purpose, 32));
  const record = vault(dir, derive("account"), "account");
  const stateKey = derive("state");
  master.fill(0);
  return {
    account: record.data.account,
    save(value) {
      record.data.account = value;
      record.flush();
    },
    state(account) {
      return vault(dir, stateKey, profile + ":" + account.key);
    },
  };
}

export async function storage(profile) {
  if (process.platform === "linux") return linuxStorage(profile);
  if (process.platform !== "darwin") throw Error("桥接服务支持 macOS 和 Linux");
  const { Entry } = await import("@napi-rs/keyring");
  const entry = new Entry("sh.kettu.weixin", profile);
  return {
    account: JSON.parse(entry.getPassword() || "null"),
    save: (value) => entry.setPassword(JSON.stringify(value)),
    state(account) {
      const keyEntry = new Entry("sh.kettu.weixin.state", profile);
      let key = keyEntry.getPassword();
      if (!key) {
        key = randomBytes(32).toString("hex");
        keyEntry.setPassword(key);
      }
      return vault(
        join(homedir(), "Library", "Application Support", "KettuWeixin"),
        Buffer.from(key, "hex"),
        profile + ":" + account.key,
      );
    },
  };
}
