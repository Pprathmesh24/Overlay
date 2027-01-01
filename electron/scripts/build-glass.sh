#!/bin/zsh
# Builds the Liquid Glass add-on (native/macos/glass.mm) into build/glass.node with the Command
# Line Tools: no node-gyp, nothing downloaded. Node-API is stable across Node and Electron
# versions, so building against the local Node's headers works in Electron.
#
#   electron/scripts/build-glass.sh        # prints the path of the built add-on
set -euo pipefail

electron_dir="${0:A:h:h}"
source_file="$electron_dir/native/macos/glass.mm"
out_dir="$electron_dir/build"
out="$out_dir/glass.node"

headers=""
for candidate in "${NODE_HEADERS:-}" /opt/homebrew/include/node /usr/local/include/node \
  "$(node -p 'require("node:path").join(process.execPath, "../../include/node")' 2>/dev/null)"; do
  if [[ -n "$candidate" && -f "$candidate/node_api.h" ]]; then headers="$candidate"; break; fi
done
if [[ -z "$headers" ]]; then
  echo "node_api.h not found (set NODE_HEADERS to Node's include/node folder)." >&2
  exit 1
fi

mkdir -p "$out_dir"
if [[ ! -f "$out" || "$source_file" -nt "$out" || "$0" -nt "$out" ]]; then
  arch="$(uname -m)"
  clang++ -ObjC++ -std=c++17 -fobjc-arc -O2 -Wall -bundle -undefined dynamic_lookup \
    -DNODE_GYP_MODULE_NAME=glass -DNAPI_VERSION=8 -I"$headers" \
    -framework AppKit -framework QuartzCore -mmacosx-version-min=26.0 -arch "$arch" \
    "$source_file" -o "$out"
fi
echo "$out"
