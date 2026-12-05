#!/usr/bin/env bash
# The web app, one directory per version, and which of them is served (deploy/README.md, "网页").
#
#   deploy/web.sh fetch TAG SHA256     gets the build of the web repository's release TAG (v1.12.15) and puts it in
#                                      a directory of its own, web-releases/TAG. Touches nothing that runs.
#   deploy/web.sh use TAG              serves that version: deploy/upgrade.sh --web web-releases/TAG, an overlap
#                                      without a stop, then prints what the new application read. Going back is
#                                      `use` with the version before.
#   deploy/web.sh use /ABSOLUTE/DIR    the same for a directory that is not under web-releases (the one from
#                                      before there were versions, to go back to it)
#   deploy/web.sh list                 the versions that are there; which one deploy/.env names, which one it
#                                      named before, and which containers have one mounted
#   deploy/web.sh prune [--keep N] [--dry-run]
#                                      removes versions nobody needs. Never: the one deploy/.env names
#                                      (KE_WEB_DIR), the one it named before (KE_WEB_DIR_BEFORE), one that any
#                                      container on this machine has mounted, running or not; and of the others
#                                      the N newest stay (default 2; N is 0 to 9999). A symbolic link somebody
#                                      put there is a name like the others, and removing it removes the link:
#                                      what it points to is not followed, read or changed.
#
# A version's directory is made once and never changed: `fetch` refuses a TAG that is there already, and nothing
# here writes into a directory after it has its name. The application reads the web app once, when it starts, so
# files changed in a directory that is mounted would be served from the next restart of that container on,
# whoever caused it: a version goes out by `use`, never by changing files.
#
# fetch, in order; the first thing that is not as it should be ends it, and nothing is left behind:
#   1. downloads keepessence-web-TAG.tar.gz, an asset of the release TAG of KeepEssenceApp/web, with no credential
#      (the repository is public), over https only, and no more than KE_WEB_MAX_DOWNLOAD_MB of it (50). The
#      package is the contents of the build with no folder around them (the web repository's
#      dev/release-tarball.mjs writes it)
#   2. its SHA-256 must be SHA256: the one from whoever decided that this version goes out
#      (gh release view TAG -R KeepEssenceApp/web --json assets -q '.assets[] | "\(.name)  \(.digest)"'; the
#      release's other asset, keepessence-web-TAG.tar.gz.sha256, is one line of sha256sum with the same number.
#      This script does not download that file: it comes from where the package comes from, so it could not
#      say more than the package itself)
#   3. it must unpack to no more than KE_WEB_MAX_UNPACKED_MB (200): measured on the way through gzip, before
#      anything of it is written, and again on what was unpacked, each file at the size a reader sees (a file
#      with holes in it is small in the package and on the disk). Unpacked in a temporary directory, it must
#      have index.html at the top; none of _headers, _redirects, .assetsignore, _worker.js there (the
#      application refuses to start on those); nothing but files and folders (no symbolic link); and a
#      version.json that is JSON, an object that says name keepessence-web, version TAG without the v, and a
#      commit's full id: {"name":"keepessence-web","version":"1.12.15","commit":"<40 hex digits>"}. The file is
#      parsed, by node in a container of the application's image with no network and nothing mounted: text
#      that only holds those words is not taken for it
#   4. copied to web-releases/TAG as KE_UID:KE_GID, readable by that user alone and writable by nobody, under
#      another name first: the directory is whole when it has its name
#
# Where: web-releases beside KE_DATA_DIR of deploy/.env (/srv/keepessence/web-releases when the data is in
# /srv/keepessence/data), or KE_WEB_RELEASES from the environment. It has to exist and belong to KE_UID:KE_GID,
# mode 0700; made once, by hand (deploy/README.md).
#
# The temporary directory of fetch (the download and the unpacked build, 250 MB at the limits above) is made in
# KE_WEB_TMP when that is set; otherwise beside web-releases, on the same file system, when whoever runs this
# can write there; otherwise in deploy/. Never in /tmp unless KE_WEB_TMP says so: /tmp may be memory. It is
# removed when fetch ends, however it ends, whatever modes the package gave its folders; one left by a fetch that
# was killed is removed by the next fetch. A fetch holds a lock on its directory while it runs, and only one that
# nobody holds is taken for left behind: two deployments on one machine may name the same KE_WEB_TMP. KE_WEB_TMP
# is an absolute path by the rule for every path here; anything else is refused before the download.
#
# What this needs on the host: bash, curl, tar, gzip, sha256sum, flock and docker. No git, no rsync, no Node, no sudo:
# what is done inside web-releases is done in a container of the application's image (keepessence-core:KE_TAG),
# as KE_UID:KE_GID, with no network and only that directory writable. Whoever may run deploy/upgrade.sh may run
# this.
#
# Settings, from the environment: KE_WEB_RELEASES, KE_WEB_TMP, KE_WEB_MAX_DOWNLOAD_MB, KE_WEB_MAX_UNPACKED_MB (see
# above); KE_WEB_DOWNLOAD, what the release's tag and file name are appended to (default
# https://github.com/KeepEssenceApp/web/releases/download), for a mirror or a walk.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
envfile=$here/.env
repo_downloads=https://github.com/KeepEssenceApp/web/releases/download
# Files of the Workers asset server that the application refuses to start on (src/node/web.ts, CONFIG_FILES).
config_files="_headers _redirects .assetsignore _worker.js"

say() { printf '%s\n' "$*"; }
die() { printf 'web: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; }

env_get() { sed -n "s/^$1=//p" "$envfile" | tail -n 1; }

# As deploy/upgrade.sh: every service is in view, whatever COMPOSE_PROFILES of deploy/.env says.
export COMPOSE_PROFILES=blue,green,tools,tunnel
compose() { docker compose -f "$here/docker-compose.yml" --env-file "$envfile" "$@"; }

settings() {
  [ -f "$envfile" ] || die "$envfile is not there (copy deploy/compose.env.example)"
  uid=$(env_get KE_UID); gid=$(env_get KE_GID); image_tag=$(env_get KE_TAG)
  [ -n "$uid" ] && [ -n "$gid" ] || die "KE_UID and KE_GID of $envfile are not set"
  [ -n "$image_tag" ] || die "KE_TAG of $envfile is empty: the application's image is what works in the directory"
  local data; data=$(env_get KE_DATA_DIR)
  releases=${KE_WEB_RELEASES:-}
  if [ -z "$releases" ]; then
    [ -n "$data" ] || die "KE_DATA_DIR of $envfile is empty, and KE_WEB_RELEASES is not set"
    releases=$(dirname "$data")/web-releases
  fi
  a_dir "$releases" || die "$releases is not an absolute path of letters, digits and . _ @ + - (no / at the end, no part that is . or ..)"
}
# The rule of deploy/upgrade.sh --web for a directory.
a_dir() { [[ "$1" =~ ^/[A-Za-z0-9._/@+-]*[A-Za-z0-9._@+-]$ ]] && [[ "/$1/" != */./* ]] && [[ "/$1/" != */../* ]]; }

# One of fetch, use and prune at a time.
locked() {
  exec 8> "$here/.web.lock"
  flock -n 8 || die "another deploy/web.sh is at work"
}

# A release tag of the web repository, and nothing that could be read as a path or an option.
a_tag() { [[ "$1" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || die "$1 is not a tag like v1.12.15"; }

# sh -c "$1" in a container of the application's image, as the owner of the directory, which is /releases there.
# No network; nothing writable but /releases. More `docker run` options may follow the script.
in_releases() {
  local script=$1; shift
  docker run --rm --network none --read-only --cap-drop ALL --user "$uid:$gid" \
    --mount "type=bind,source=$releases,target=/releases" "$@" \
    --entrypoint sh "keepessence-core:$image_tag" -c "$script"
}
releases_ready() {
  docker image inspect "keepessence-core:$image_tag" > /dev/null 2>&1 || die "there is no image keepessence-core:$image_tag on this machine (KE_TAG of $envfile)"
  in_releases 'test -d /releases && test -w /releases && test -x /releases' \
    || die "$releases is not there, or not a directory that $uid:$gid can write. Once: sudo install -d -o $uid -g $gid -m 700 $releases"
}

# Reads a version.json on its input and says whether it is the one of the release $1 (a version, no v): JSON, an
# object, name keepessence-web, that version, a commit's full id. Prints "version commit" and ends 0, or prints
# what is wrong and ends 3. What it quotes of the file is quoted as JSON and cut short.
version_check='
let text = "";
process.stdin.setEncoding("utf8").on("data", (d) => { text += d; }).on("end", () => {
  const no = (why) => { console.log(why); process.exit(3); };
  const show = (v) => (v === undefined ? "\"\"" : String(JSON.stringify(v)).slice(0, 80));
  let json;
  try { json = JSON.parse(text); } catch { no("version.json is not JSON"); }
  if (json === null || typeof json !== "object" || Array.isArray(json)) no("version.json is JSON, but not an object");
  const want = process.argv[1];
  if (json.version !== want) no("version.json says version " + show(json.version) + ", the tag is v" + want + ": this is not the build of that tag");
  if (json.name !== "keepessence-web") no("version.json says name " + show(json.name) + ", not \"keepessence-web\": this is not a package of a release of the web repository");
  if (typeof json.commit !== "string" || !/^[0-9a-f]{40}$/.test(json.commit)) no("version.json says commit " + show(json.commit) + ", which is not the full id of a commit: this is not a package of a release of the web repository");
  console.log(json.version + " " + json.commit);
});
'
# That check, run where nothing can come of the file: node of the application's image, the file on its input,
# no network, nothing mounted, nothing writable.
checked_version() {
  docker run --rm -i --network none --read-only --cap-drop ALL --user "$uid:$gid" \
    --entrypoint node "keepessence-core:$image_tag" -e "$version_check" "$2" < "$1"
}

# Is this directory a build that the application will start on, and the build of this tag?
check_build() {
  local dir=$1 tag=$2 name odd says status=0
  [ -f "$dir/index.html" ] && [ ! -L "$dir/index.html" ] || die "the build has no index.html at its top: the application would not start on it"
  for name in $config_files; do
    [ ! -e "$dir/$name" ] && [ ! -L "$dir/$name" ] || die "the build has $name at its top, a setting of the Workers asset server: the application would not start on it"
  done
  odd=$(find "$dir" ! -type f ! -type d | head -n 5)
  [ -z "$odd" ] || die "the build holds something that is neither a file nor a folder (a symbolic link?): $(printf '%s' "$odd" | sed "s|^$dir/||" | tr '\n' ' ')"
  [ -f "$dir/version.json" ] || die "the build has no version.json: it does not say which version it is"
  [ "$(wc -c < "$dir/version.json")" -le 65536 ] || die "version.json is larger than 64 kB: this is not a package of the web repository's release"
  says=$(checked_version "$dir/version.json" "${tag#v}") || status=$?
  if [ "$status" = 3 ]; then die "$says"; fi
  [ "$status" = 0 ] && [[ "$says" =~ ^[^\ ]+\ [0-9a-f]{40}$ ]] || die "could not read version.json in a container of keepessence-core:$image_tag (status $status): nothing was put in place"
  build_says=$says
}

# A number of megabytes from the environment, or the default.
megabytes() {
  local n=${!1:-$2}
  [[ "$n" =~ ^[1-9][0-9]{0,4}$ ]] || die "$1 is a number of megabytes, 1 to 99999: $n is not"
  echo "$n"
}
# Where fetch works: see the head of this script.
work_base() {
  local base=${KE_WEB_TMP:-}
  if [ -n "$base" ]; then
    tmp_ok
  else
    base=$(dirname "$releases")
    [ -d "$base" ] && [ -w "$base" ] && [ -x "$base" ] || base=$here
    # docker is handed this path in the last step: one it would not take is found out here.
    a_dir "$base" || die "the temporary directory would be made in $base, which is not an absolute path of letters, digits and . _ @ + -: name another with KE_WEB_TMP. Nothing was downloaded"
  fi
  echo "$base"
}
# KE_WEB_TMP, when it is set, before anything else is looked at: a path by the rule of every other one here (it
# is handed to docker in the last step, where a relative path or a comma would end the fetch), and a directory.
tmp_ok() {
  local base=${KE_WEB_TMP:-}
  [ -n "$base" ] || return 0
  a_dir "$base" || die "KE_WEB_TMP: $base is not an absolute path of letters, digits and . _ @ + - (no / at the end, no part that is . or ..). Nothing was downloaded"
  [ -d "$base" ] && [ -w "$base" ] && [ -x "$base" ] || die "KE_WEB_TMP: $base is not a directory that $(id -un) can write. Nothing was downloaded"
}
# A fetch holds a lock on its temporary directory for as long as it runs: one whose lock can be taken is nobody's.
abandoned() { [ -d "$1" ] && [ ! -L "$1" ] && flock -n "$1" true 2> /dev/null; }
# A package may give its folders any mode, none at all too: ours first, then away with it.
remove_work() { chmod -R u+rwx "$@" 2> /dev/null || true; rm -rf "$@"; }

fetch() {
  [ $# -eq 2 ] || die "fetch needs a tag and the SHA-256 of its build: deploy/web.sh fetch v1.12.15 <64 hex digits>"
  local tag=$1 sha=${2#sha256:} url have work
  a_tag "$tag"
  sha=$(printf '%s' "$sha" | tr 'A-F' 'a-f')
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "the SHA-256 is 64 hex digits (with or without sha256: in front)"
  local max_download max_unpacked base stale size
  max_download=$(megabytes KE_WEB_MAX_DOWNLOAD_MB 50)
  max_unpacked=$(megabytes KE_WEB_MAX_UNPACKED_MB 200)
  tmp_ok
  settings; locked
  # Before anything is downloaded: the image that reads the build, and the directory it goes to, are there.
  releases_ready

  base=$(work_base)
  # One of these that nobody holds was left by a fetch that was killed. One that is held is at work: the fetch of
  # another deployment on this machine that has its temporary directory in the same place.
  for stale in "$base"/.web-fetch.*; do
    if abandoned "$stale"; then remove_work "$stale"; fi
  done
  work=$(mktemp -d "$base/.web-fetch.XXXXXX")
  # shellcheck disable=SC2064
  trap "remove_work '$work'" EXIT
  exec 7< "$work"
  flock -n 7 || die "could not take the lock on $work"
  url=${KE_WEB_DOWNLOAD:-$repo_downloads}/$tag/keepessence-web-$tag.tar.gz
  say "downloading $url"
  # https and nothing else, redirects included, unless the address was given by hand.
  local only=(--proto '=https' --proto-redir '=https')
  if [ -n "${KE_WEB_DOWNLOAD:-}" ]; then only=(); fi
  curl -fsSL "${only[@]}" --retry 2 --max-time 300 --max-filesize $((max_download * 1048576)) -o "$work/web.tar.gz" "$url" \
    || die "could not download $url (is there a release $tag, with this file attached, of no more than $max_download MB?)"
  # curl holds to that limit only when the server says the size beforehand.
  size=$(wc -c < "$work/web.tar.gz")
  [ "$size" -le $((max_download * 1048576)) ] || die "the file is $size bytes, more than $max_download MB (KE_WEB_MAX_DOWNLOAD_MB). Nothing was unpacked"
  have=$(sha256sum < "$work/web.tar.gz" | cut -d ' ' -f 1)
  [ "$have" = "$sha" ] || die "the SHA-256 does not match: the file is $have, expected $sha. Nothing was unpacked"
  say "sha256 matches: $have"

  # How much it unpacks to, counted as it comes out of gzip and not one byte past the limit; nothing is written.
  size=$( (gzip -dc "$work/web.tar.gz" 2> /dev/null || true) | head -c $((max_unpacked * 1048576 + 1)) | wc -c)
  [ "$size" -le $((max_unpacked * 1048576)) ] || die "the file unpacks to more than $max_unpacked MB (KE_WEB_MAX_UNPACKED_MB). Nothing was unpacked"
  mkdir "$work/build"
  tar -xzf "$work/web.tar.gz" -C "$work/build" --no-same-owner --no-same-permissions || die "the file is not a tar.gz that unpacks"
  # Whatever modes the package gave: this user can go through all of it. (Links found on the way are not followed.)
  chmod -R u+rwX "$work/build"
  # Once more, on what was written: a file with holes in it (tar's sparse entries) is a few bytes on the way
  # through gzip and on the disk, and as large as it says to whoever reads it. Counted as a reader would.
  size=$(du -sb "$work/build" | cut -f 1)
  [[ "$size" =~ ^[0-9]+$ ]] || die "could not measure what was unpacked: nothing was put in place"
  [ "$size" -le $((max_unpacked * 1048576)) ] || die "the file unpacks to $size bytes as a reader counts them (files with holes in them), more than $max_unpacked MB (KE_WEB_MAX_UNPACKED_MB). Nothing was put in place"
  check_build "$work/build" "$tag"
  say "the build is in order: $(find "$work/build" -type f | wc -l) files, version ${build_says% *}, commit ${build_says#* }"

  # The container reads the build as another user.
  chmod a+rx "$work"; chmod -R a+rX "$work/build"
  local status=0
  in_releases '
    set -eu
    if [ -e "/releases/$TAG" ] || [ -L "/releases/$TAG" ]; then exit 4; fi
    if [ -L "/releases/.tmp-$TAG" ]; then rm -f "/releases/.tmp-$TAG"; fi
    if [ -e "/releases/.tmp-$TAG" ]; then chmod -R u+rwx "/releases/.tmp-$TAG"; rm -rf "/releases/.tmp-$TAG"; fi
    cp -R /build "/releases/.tmp-$TAG"
    chmod -R u=rX,go= "/releases/.tmp-$TAG"
    mv -T "/releases/.tmp-$TAG" "/releases/$TAG"
  ' -e "TAG=$tag" --mount "type=bind,source=$work/build,target=/build,readonly" || status=$?
  if [ "$status" = 4 ]; then die "$releases/$tag is there already. A version's directory is made once and not written again; if it is wrong, find out why before anything else (deploy/web.sh list shows who uses it)"; fi
  [ "$status" = 0 ] || die "could not put the build in $releases/$tag (status $status)"
  say "ready: $releases/$tag. Nothing serves it yet: deploy/web.sh use $tag"
}

# What the application that serves now read at its start, and from where.
report() {
  local live id
  live=$("$here/upgrade.sh" --live)
  id=$(compose ps -q "$live" | head -n 1)
  say "--- $live"
  compose logs --no-log-prefix "$live" 2> /dev/null | grep 'web app:' | tail -n 1 || say "(no 'web app:' line in its log)"
  say "mounted at /web: $(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/web"}}{{.Source}}{{end}}{{end}}' "$id")"
  say "version.json: $(compose exec -T "$live" sh -c 'cat /web/version.json 2> /dev/null || echo "(none in this build)"' | tr -d '\n')"
  say "deploy/.env: KE_WEB_DIR=$(env_get KE_WEB_DIR)  KE_WEB_DIR_BEFORE=$(env_get KE_WEB_DIR_BEFORE)"
}

use() {
  [ $# -eq 1 ] || die "use needs a tag (v1.12.15) or an absolute directory"
  local target=$1 dir
  settings; locked
  if [[ "$target" == /* ]]; then
    dir=${target%/}
  else
    a_tag "$target"
    releases_ready
    in_releases 'test -f "/releases/$TAG/index.html"' -e "TAG=$target" || die "$releases/$target is not there (or has no index.html): deploy/web.sh fetch $target <sha256> first; deploy/web.sh list shows what is there"
    dir=$releases/$target
  fi
  "$here/upgrade.sh" --web "$dir"
  report
}

# Every bind mount at /web of every container on this machine, running or not: "container-name<TAB>source".
# A container that is gone between the listing and the question (a short-lived one of anybody's) has nothing
# mounted and is left out: docker says "No such object" or "No such container" of it (in small letters from
# docker 29 on: "error: no such object"), and only those words are taken for it. Anything else docker does not answer ends the command, "no such file or directory" of its socket
# included: what cannot be asked is not taken for "not mounted".
mounted() {
  local ids id out err format='{{$n := .Name}}{{range .Mounts}}{{if eq .Destination "/web"}}{{$n}}{{"\t"}}{{.Source}}{{"\n"}}{{end}}{{end}}'
  ids=$(docker ps -aq) || die "could not list the containers on this machine: nothing was removed"
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086
  if ! out=$(docker inspect --format "$format" $ids 2> /dev/null); then
    out=
    for id in $ids; do
      if err=$(docker inspect --format "$format" "$id" 2>&1); then
        out+=$err$'\n'
      elif ! grep -qiE 'no such (object|container)' <<< "$err"; then
        die "could not ask docker what container $id has mounted ($(head -n 1 <<< "$err")): nothing was removed"
      fi
    done
  fi
  sed '/^$/d; s|^/||' <<< "$out"
}
# The names under web-releases with the version each says it is: "name<TAB>version", "-" when it does not say,
# "link" for a symbolic link (which is not followed: not to see what it is, not to read a version).
versions() {
  in_releases '
    cd /releases
    for d in * .tmp-*; do
      if [ -L "$d" ]; then printf "%s\t%s\n" "$d" "link"; continue; fi
      [ -d "$d" ] || continue
      v=$(sed -n "s/.*\"version\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$d/version.json" 2> /dev/null | head -n 1)
      printf "%s\t%s\n" "$d" "${v:--}"
    done
  ' | sort -V
}
# Why this name stays whatever else is true; empty when nothing holds it. By the last part of the path: a
# directory of the same name somewhere else keeps this one too, which errs on the side of keeping.
held() {
  local name=$1 why="" line
  if [ "$(basename "$(env_get KE_WEB_DIR)")" = "$name" ]; then why="deploy/.env names it"; fi
  if [ "$(basename "$(env_get KE_WEB_DIR_BEFORE)")" = "$name" ]; then why="${why:+$why; }the one before"; fi
  while IFS=$'\t' read -r container source; do
    if [ "$(basename "$source")" = "$name" ]; then why="${why:+$why; }mounted by $container"; fi
  done <<< "$mounts"
  printf '%s' "$why"
}

list() {
  [ $# -eq 0 ] || die "list takes nothing"
  settings; releases_ready
  local name version why all
  mounts=$(mounted) || exit 1
  all=$(versions)
  say "$releases:"
  if [ -z "$all" ]; then say "  (empty)"; fi
  while IFS=$'\t' read -r name version; do
    [ -n "$name" ] || continue
    why=$(held "$name")
    if [[ "$name" == .tmp-* ]]; then why="left by a fetch that did not finish; prune removes it"; fi
    printf '  %-16s version %-12s %s\n' "$name" "$version" "$why"
  done <<< "$all"
  say "deploy/.env: KE_WEB_DIR=$(env_get KE_WEB_DIR)  KE_WEB_DIR_BEFORE=$(env_get KE_WEB_DIR_BEFORE)"
}

prune() {
  local keep=2 dry=0
  while [ $# -gt 0 ]; do
    case "$1" in
      # Four digits at most: a number the shell cannot count to would be compared as "no", and nothing would stay.
      --keep) [ $# -ge 2 ] && [[ "$2" =~ ^[0-9]{1,4}$ ]] || die "--keep needs a number, 0 to 9999: nothing was removed"; keep=$((10#$2)); shift 2 ;;
      --dry-run) dry=1; shift ;;
      *) die "prune: unknown argument $1" ;;
    esac
  done
  settings; locked
  # Not while an upgrade runs: it may be about to start a container on a directory that nothing names yet.
  exec 9> "$here/.upgrade.lock"
  flock -n 9 || die "an upgrade is running: prune afterwards"
  releases_ready
  local name version why kept=0 remove=()
  mounts=$(mounted) || exit 1
  # Newest first, so that the ones that stay for being new are the newest.
  while IFS=$'\t' read -r name version; do
    [ -n "$name" ] || continue
    if [[ "$name" == .tmp-* ]]; then say "remove  $name (left by a fetch that did not finish)"; remove+=("$name"); continue; fi
    why=$(held "$name")
    if [ -n "$why" ]; then say "keep    $name ($why)"; continue; fi
    if [ "$kept" -lt "$keep" ]; then kept=$((kept + 1)); say "keep    $name (one of the $keep newest of the rest)"; continue; fi
    say "remove  $name"; remove+=("$name")
  done <<< "$(versions | sort -r -V)"
  if [ ${#remove[@]} -eq 0 ]; then say "nothing to remove"; return 0; fi
  if [ "$dry" = 1 ]; then say "--dry-run: nothing was removed"; return 0; fi
  for name in "${remove[@]}"; do
    # The name comes from a listing of the directory itself; all the same, never a path.
    [[ "$name" != */* ]] && [ "$name" != . ] && [ "$name" != .. ] || die "refusing to remove $name"
    # A link is removed as a link. chmod -R given a link would go to what it points to: a version being served.
    in_releases '
      set -eu
      if [ -L "/releases/$NAME" ]; then rm -f "/releases/$NAME"; exit 0; fi
      chmod -R u+rwx "/releases/$NAME"
      rm -rf "/releases/$NAME"
    ' -e "NAME=$name" || die "could not remove $releases/$name"
  done
  say "removed ${#remove[@]}"
}

command=${1:-}
[ $# -eq 0 ] || shift
case "$command" in
  fetch) fetch "$@" ;;
  use) use "$@" ;;
  list) list "$@" ;;
  prune) prune "$@" ;;
  -h | --help | help) usage ;;
  "") usage >&2; exit 1 ;;
  *) die "unknown command $command (fetch, use, list, prune; --help)" ;;
esac
