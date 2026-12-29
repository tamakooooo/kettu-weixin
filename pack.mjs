// Build one cross-platform release archive. Both macOS and Linux use the same
// plugin identity, channel id and page layout: no host-specific renaming.
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const source = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(source, "plugin.json"), "utf8"));
const skipped = new Set(["node_modules", ".git", ".DS_Store"]);
const staging = mkdtempSync(join(tmpdir(), "kettu-weixin-pack-"));
try {
  const folder = join(staging, "kettu-weixin");
  cpSync(source, folder, {
    recursive: true,
    filter(path) {
      const rel = relative(source, path);
      if (!rel) return true;
      return (
        !rel.split(sep).some((part) => skipped.has(part)) &&
        !/\.(?:tar\.gz|tgz)$/.test(rel)
      );
    },
  });
  const output = join(
    source,
    "..",
    `kettu-weixin-${manifest.version}.tar.gz`,
  );
  // bsdtar on macOS otherwise adds extended attributes that GNU tar on
  // Linux warns about while unpacking.
  const flags = process.platform === "darwin" ? ["--no-xattrs"] : [];
  execFileSync(
    "tar",
    [...flags, "-czf", output, "-C", staging, "kettu-weixin"],
    { env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  console.log(output);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
