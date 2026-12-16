#!/usr/bin/env bash
# Builds dist/AttendanceApp.exe (Windows, single file, no Node.js install needed).
# Usage: ./build-exe.sh            -> Windows exe
#        ./build-exe.sh linux      -> Linux binary (for testing the packaging)
set -euo pipefail
cd "$(dirname "$0")"
TARGET="${1:-win}"
V="$(node -v)"                       # the Node binary must match the version that builds the blob
mkdir -p build dist

npx esbuild server.js --bundle --platform=node --format=cjs --outfile=build/app.js --log-level=warning

node -e '
const fs = require("fs");
const assets = {};
for (const f of fs.readdirSync("public")) assets["public/" + f] = "public/" + f;
fs.writeFileSync("build/sea-config.json", JSON.stringify({
  main: "build/app.js", output: "build/sea-prep.blob",
  disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false, assets }, null, 2));'
node --experimental-sea-config build/sea-config.json

if [ "$TARGET" = "linux" ]; then
  OUT=dist/attendance-app-linux; cp "$(command -v node)" "$OUT"
else
  OUT=dist/AttendanceApp.exe
  [ -f "build/node-$V.exe" ] || curl -fsSL -o "build/node-$V.exe" "https://nodejs.org/dist/$V/win-x64/node.exe"
  cp "build/node-$V.exe" "$OUT"
fi
chmod u+w "$OUT"
npx postject "$OUT" NODE_SEA_BLOB build/sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
echo "Built $OUT"
