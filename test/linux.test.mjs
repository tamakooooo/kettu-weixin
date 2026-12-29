import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import {
  chromiumOptions,
  linuxAutoKeyPath,
  linuxStorage,
} from "../bridge/platform.mjs";
import { compose } from "../bridge/compose.mjs";
import { bridge } from "../bridge/server.mjs";
import { once } from "node:events";

test("Linux 无桌面存储：终端解锁后可用 systemd 凭据恢复，同一口令不同端口相互隔离", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "wx-platform-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const pass = randomBytes(32).toString("hex");
  const cli = { XDG_STATE_HOME: home, WEIXIN_UNLOCK_FD: "3" };
  const storage = linuxStorage("default", cli, (fd) => {
    assert.equal(fd, 3);
    return pass;
  });
  assert.equal(storage.account, undefined);
  const account = { id: "wx", key: "local-only", token: "private-test-data" };
  storage.save(account);
  const state = storage.state(account);
  state.data.contexts = [["u", "private-context"]];
  state.flush();
  const dir = join(home, "kettu-weixin", "default");
  assert.equal(statSync(dir).mode & 0o077, 0);
  for (const file of readdirSync(dir)) {
    const path = join(dir, file);
    assert.equal(statSync(path).mode & 0o077, 0);
    for (const value of [pass, account.key, account.token, "private-context"])
      assert(!readFileSync(path).includes(value));
  }
  assert.throws(() => linuxStorage("default", cli, () => pass + "wrong"));
  const system = {
    XDG_STATE_HOME: home,
    CREDENTIALS_DIRECTORY: "/run/credentials/test",
  };
  const recovered = linuxStorage("default", system, (p) => {
    assert.equal(p, "/run/credentials/test/weixin-key");
    return pass + "\n";
  });
  assert.deepEqual(recovered.account, account);
  assert.deepEqual(recovered.state(account).data.contexts, state.data.contexts);
  assert.equal(linuxStorage("port-8788", cli, () => pass).account, undefined);
  const app = bridge(
    recovered.account,
    recovered.save,
    recovered.state(recovered.account),
  );
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => app.close());
  const response = await fetch(
    "http://127.0.0.1:" + app.address().port + "/identity",
    {
      method: "POST",
      body: "{}",
      headers: { Authorization: "Bearer " + account.key },
    },
  );
  assert.equal((await response.json()).id, "wx");
});
test("Linux 自动模式生成独立本机凭据，不覆盖已有口令账号", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wx-auto-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    XDG_STATE_HOME: join(home, "state"),
    XDG_CONFIG_HOME: join(home, "config"),
    WEIXIN_AUTO_UNLOCK: "1",
  };
  const storage = linuxStorage("default", env);
  assert.equal(storage.account, undefined);
  const account = { id: "wx", key: "auto-bridge-key", token: "private-token" };
  storage.save(account);
  const keyPath = linuxAutoKeyPath("default", env);
  assert.equal(statSync(keyPath).mode & 0o077, 0);
  const autoKey = readFileSync(keyPath, "utf8").trim();
  assert.ok(autoKey.length >= 32);
  const dir = join(env.XDG_STATE_HOME, "kettu-weixin", "default");
  for (const name of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, name));
    assert(!bytes.includes(autoKey));
    assert(!bytes.includes("private-token"));
  }
  assert.deepEqual(linuxStorage("default", env).account, account);
  assert.equal(linuxStorage("port-8788", env).account, undefined);
  assert.notEqual(
    readFileSync(linuxAutoKeyPath("port-8788", env), "utf8").trim(),
    autoKey,
  );
  // A vault whose local key disappeared is not silently re-keyed.
  rmSync(keyPath);
  assert.throws(() => linuxStorage("default", env), /口令保护/);
  assert.equal(existsSync(keyPath), false);

  // A vault created with the manual passphrase is left alone too.
  const other = mkdtempSync(join(tmpdir(), "wx-manual-"));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  const manual = linuxStorage(
    "default",
    { XDG_STATE_HOME: join(other, "state"), WEIXIN_UNLOCK_FD: "3" },
    () => randomBytes(32).toString("hex"),
  );
  manual.save({ ...account, key: "manual-key" });
  const autoEnv = {
    XDG_STATE_HOME: join(other, "state"),
    XDG_CONFIG_HOME: join(other, "config"),
    WEIXIN_AUTO_UNLOCK: "1",
  };
  assert.throws(() => linuxStorage("default", autoEnv), /口令保护/);
  assert.equal(existsSync(linuxAutoKeyPath("default", autoEnv)), false);
});
test("Linux 无解锁来源或弱口令拒绝启动", () => {
  assert.throws(() => linuxStorage("default", {}));
  assert.throws(() =>
    linuxStorage("default", { WEIXIN_UNLOCK_FD: "3" }, () => "abc"),
  );
  assert.throws(() =>
    linuxStorage("default", { XDG_STATE_HOME: "relative/path" }),
  );
});
test("Chrome 路径按主机选择，保留浏览器沙箱", () => {
  const options = chromiumOptions(
    "linux",
    {},
    (path) => path === "/usr/bin/chromium",
  );
  assert.equal(options.executablePath, "/usr/bin/chromium");
  assert.equal(
    chromiumOptions("linux", {}, (path) => path === "/snap/bin/chromium")
      .executablePath,
    "/snap/bin/chromium",
  );
  assert.equal(options.headless, true);
  assert.equal(options.chromiumSandbox, true);
  assert.equal(chromiumOptions("darwin", {}).channel, "chrome");
  assert.throws(() => chromiumOptions("linux", {}, () => false));
  assert.throws(() =>
    chromiumOptions("linux", { WEIXIN_CHROMIUM: "relative" }, () => true),
  );
});
test("服务器缺少浏览器时，表格和公式退回文字", async (t) => {
  const old = process.env.WEIXIN_CHROMIUM;
  t.after(() => {
    if (old === undefined) delete process.env.WEIXIN_CHROMIUM;
    else process.env.WEIXIN_CHROMIUM = old;
  });
  process.env.WEIXIN_CHROMIUM = "/missing/chromium";
  const out = await compose(
    { body: "| A | B |\n| --- | --- |\n| foo | bar |\n$$x^2$$" },
    { render: true },
  );
  assert.match(out[0].text, /foo/);
  assert.match(out[0].text, /x\^2/);
});
