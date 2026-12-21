#!/usr/bin/env bash
# Builds better-sqlite3 on another SQLite and prints the path of the addon.
#   build-sqlite.sh <year> <amalgamation number> <sha256 of the zip>
set -euo pipefail

year="$1" number="$2" sha256="$3"
package="$PWD/node_modules/better-sqlite3"
work="$(mktemp -d)"
zip="$work/sqlite.zip"

curl -fsSL --retry 3 "https://www.sqlite.org/$year/sqlite-amalgamation-$number.zip" -o "$zip"
echo "$sha256  $zip" | sha256sum --check --quiet
unzip -q "$zip" -d "$work"
source="$work/sqlite-amalgamation-$number"

# A custom amalgamation is compiled without the package's own options, so they go into the file.
# The options left out need an amalgamation that was generated with them.
sed -n "s/^ *'\(SQLITE_[^']*\)',\{0,1\}$/\1/p" "$package/deps/defines.gypi" |
  grep -vE '^SQLITE_(OMIT_|ENABLE_UPDATE_DELETE_LIMIT|ENABLE_COLUMN_METADATA)' |
  sed -E 's/^([A-Z0-9_]+)=(.*)$/#define \1 \2/; t; s/^(.*)$/#define \1 1/' >"$work/defines.h"
cat "$work/defines.h" "$source/sqlite3.c" >"$work/sqlite3.c"
mv "$work/sqlite3.c" "$source/sqlite3.c"

(cd "$package" && npx --yes node-gyp@13.1.0 rebuild --release --force_build=1 --sqlite3="$source") >&2
echo "$package/build/Release/better_sqlite3.node"
