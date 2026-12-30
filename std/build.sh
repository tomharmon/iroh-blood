#!/bin/sh
# Builds the standard library this port needs: that of Blood 0.0.28 plus many-datagrams.patch.
#
#   sh std/build.sh [DIR]      DIR is std/store unless given, and must not exist yet
#
# Needs git, a network connection and the released `blood` 0.0.28, which stays as it is.
set -eu

version=0.0.28
commit=c3b7430d145ebedb7248e0b92a86780d14c8c211
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/store}

case $(blood --version) in
    *"$version"*) ;;
    *) echo "this patch is for blood $version, not $(blood --version)" >&2; exit 1 ;;
esac
if [ -e "$out" ]; then echo "$out already exists" >&2; exit 1; fi
mkdir -p "$out"
out=$(cd "$out" && pwd)
# Programs on Windows do not know paths like /c/dir.
if command -v cygpath >/dev/null; then out=$(cygpath -m "$out"); fi

work=$(mktemp -d)
[ -n "$work" ] || exit 1
trap 'cd / && rm -rf "$work"' EXIT
cd "$work"

git -c advice.detachedHead=false clone -q --depth 1 --branch "v$version" \
    -c core.autocrlf=false -c core.longpaths=true https://github.com/anomalyco/blood.git blood
cd blood
if [ "$(git rev-parse HEAD)" != "$commit" ]; then echo "v$version is not the commit expected" >&2; exit 1; fi
git apply < "$here/many-datagrams.patch"
BLOOD_STD_STORE=0 blood build --std-store "$out"

echo
echo "Now set this wherever you use blood on iroh:"
echo "  export BLOOD_STD_STORE='$out'"
