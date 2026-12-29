import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
export const hash = (x) => createHash("sha256").update(x).digest("hex");
export function vault(dir, key, id) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, hash(id) + ".bin");
  let data = {};
  try {
    const b = readFileSync(path);
    const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
    d.setAAD(Buffer.from(id));
    d.setAuthTag(b.subarray(12, 28));
    data = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  return {
    data,
    flush() {
      const iv = randomBytes(12),
        c = createCipheriv("aes-256-gcm", key, iv);
      c.setAAD(Buffer.from(id));
      const body = Buffer.concat([c.update(JSON.stringify(data)), c.final()]);
      const tmp = path + "." + randomUUID();
      writeFileSync(tmp, Buffer.concat([iv, c.getAuthTag(), body]), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
      renameSync(tmp, path);
    },
  };
}
export function recent(map, k, v, limit = 200) {
  map.delete(k);
  map.set(k, v);
  while (map.size > limit) map.delete(map.keys().next().value);
}
export async function retry(fn, pause = sleep) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (
        i >= 2 ||
        !(
          e.code === -2 ||
          e.code === 429 ||
          e.code >= 500 ||
          e.name === "TimeoutError" ||
          e instanceof TypeError ||
          e.transient
        )
      )
        throw e;
      await pause((e.code === -2 || e.code === 429 ? 1500 : 400) * 2 ** i);
    }
  }
}
// Commit each confirmed part separately. Replays reuse the same client_id.
export function journal(store) {
  const sent = new Map(store.data.sent),
    queues = new Map();
  return (user, job, work) => {
    const run = (queues.get(user) || Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const part = async (index, fn) => {
          const id = hash(JSON.stringify([user, job, index]));
          if (sent.has(id)) return;
          await retry(() => fn("kettu-" + id.slice(0, 32)));
          recent(sent, id, Date.now(), 512);
          store.data.sent = [...sent];
          store.flush();
        };
        await work(part);
      });
    queues.set(user, run);
    return run.finally(() => {
      if (queues.get(user) === run) queues.delete(user);
    });
  };
}
