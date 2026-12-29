#!/bin/zsh
set -e
cd "${0:A:h}/bridge"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
exec node service.mjs --stop
