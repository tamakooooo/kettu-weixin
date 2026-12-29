#!/bin/zsh
set -e
cd "${0:A:h}/bridge"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
node -e 'if (+process.versions.node.split(".")[0]<25) {console.error("请使用 Node.js 25 或更新版本");process.exit(1)}'
exec node server.mjs "$@"
