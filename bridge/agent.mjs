// Local helper started by the Kettu plugin. It keeps the bridge key out of plugin
// settings and out of command lines, and answers as one JSON line on stdout.
import { storage } from "./platform.mjs";

const port = Number(process.env.WEIXIN_PORT || 8787);
const profile = port === 8787 ? "default" : "port-" + port;
const url = "http://127.0.0.1:" + port;

/** @param {unknown} value */
const print = (value) => process.stdout.write(JSON.stringify(value) + "\n");

async function readInput() {
  let text = "";
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 300000) throw Error("too large");
  }
  return text;
}

function reasonOf(error) {
  return error && typeof error === "object" && "code" in error && error.code === "LOCKED"
    ? "locked"
    : "unavailable";
}

async function main() {
  const command = process.argv[2];
  if (command === "info") {
    try {
      const credentials = await storage(profile);
      const account = credentials.account;
      if (!account || !account.key) return print({ ok: false, reason: "missing" });
      return print({ ok: true, url, key: account.key });
    } catch (error) {
      return print({ ok: false, reason: reasonOf(error) });
    }
  }
  const path = process.argv[3] || "/manage";
  if (
    command !== "post" ||
    !["/manage", "/identity", "/poll", "/text", "/typing"].includes(path)
  )
    return print({ __error: "path" });
  let credentials;
  try {
    credentials = await storage(profile);
  } catch (error) {
    return print({ __error: reasonOf(error) });
  }
  const key = credentials.account?.key;
  if (!key) return print({ __offline: true });
  let body;
  try {
    body = await readInput();
    JSON.parse(body);
  } catch {
    return print({ __error: "body" });
  }
  try {
    const response = await fetch(url + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(path === "/poll" ? 50000 : 15000),
    });
    if (response.status !== 200) return print({ __status: response.status });
    print(JSON.parse(await response.text()));
  } catch {
    print({ __offline: true });
  }
}

main().catch(() => print({ __error: "unavailable" }));
