#!/usr/bin/env bash
# Install the Mono MDK and a Xamarin SDK from their .pkg files, or restore
# them from an earlier run's archive.
#
# Usage: xamarin-toolchain.sh <cache-hit> <archive> <pkg-url> <sha256> [<pkg-url> <sha256> ...]
#
# <cache-hit> is the cache-hit output of the actions/cache step that keeps
# <archive>. Running the installers takes 3 to 5 minutes; unpacking the
# archive takes well under one.
set -euo pipefail

hit="$1"
archive="$2"
shift 2

mono_commands=/Library/Frameworks/Mono.framework/Versions/Current/Commands

if [ "$hit" = "true" ] && [ -s "$archive" ]; then
  echo "Restoring Mono and Xamarin from the cache"
  # -P: the archive holds paths below /etc and /usr/local, which are symlinks on macOS
  sudo tar -xpPf "$archive" -C /
else
  ids_before=$(pkgutil --pkgs | sort)

  while [ $# -ge 2 ]; do
    url="$1"
    sha="$2"
    shift 2
    pkg="${RUNNER_TEMP:-/tmp}/$(basename "$url")"
    curl -fsSL -o "$pkg" "$url"
    echo "$sha  $pkg" | shasum -a 256 -c -
    sudo installer -pkg "$pkg" -target /
    rm -f "$pkg"
  done

  # Archive everything these packages put down, so the next run can skip the
  # installers: the whole framework folders (the postinstall scripts add links
  # there), the packages' files outside them and the command links to them.
  frameworks='^/Library/Frameworks/(Mono|Xamarin\.[A-Za-z]+)\.framework(/|$)'
  list=$(mktemp)
  {
    for d in /Library/Frameworks/Mono.framework /Library/Frameworks/Xamarin.*.framework; do
      if [ -e "$d" ]; then echo "$d"; fi
    done
    for id in $(comm -13 <(echo "$ids_before") <(pkgutil --pkgs | sort)); do
      location=$(pkgutil --pkg-info "$id" | sed -n 's/^location: //p')
      location="${location#/}"
      pkgutil --files "$id" | while IFS= read -r f; do
        p="/${location:+$location/}$f"
        if [ -L "$p" ] || { [ -e "$p" ] && [ ! -d "$p" ]; }; then
          echo "$p"
        fi
      done | grep -Ev "$frameworks" || true
    done
    find /usr/local/bin /etc/paths.d -maxdepth 1 \( -lname '*Mono.framework*' -o -lname '*Xamarin*' \) 2>/dev/null || true
    if [ -e /etc/paths.d/mono-commands ]; then echo /etc/paths.d/mono-commands; fi
  } | sort -u > "$list"

  echo "Archiving $(wc -l < "$list" | tr -d ' ') files for the cache"
  sudo tar -cPf "$archive" -T "$list"
  sudo chown "$(id -u):$(id -g)" "$archive"
  rm -f "$list"
fi

# The installers add Mono's commands through /etc/paths.d, which a running
# job does not reread.
echo "$mono_commands" >> "$GITHUB_PATH"
"$mono_commands/mono" --version | head -1
