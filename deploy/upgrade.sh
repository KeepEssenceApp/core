#!/usr/bin/env bash
# Replaces the running application with another image, behind the proxy (deploy/README.md, "升级").
#
#   deploy/upgrade.sh [--stop-first] [TAG]     TAG: the image keepessence-core:TAG, built before (default: KE_TAG
#                                              of deploy/.env, which starts the same image again: after a change
#                                              of deploy/app.env)
#   deploy/upgrade.sh --web DIR [TAG]          the same, and the new one serves the web app of DIR, an absolute path
#                                              on the host, in place of KE_WEB_DIR of deploy/.env (deploy/web.sh
#                                              puts a version of the web app in a directory of its own and calls
#                                              this). Not with --stop-first: see below
#   deploy/upgrade.sh --live                   prints the service that serves now: core-blue or core-green
#
# The application is two services, core-blue and core-green; one serves, the other is not running. An upgrade:
#
#   default        start the other one on TAG, wait until it answers, move the proxy to it, stop the old one.
#                  The two overlap for a few seconds on the same database. For an image whose migrations only add
#                  (tables, indexes, columns that are nullable or have a default), or that has none.
#   --stop-first   move the proxy to the other one (not running yet: the proxy holds what arrives), stop the old
#                  one, which finishes what it is answering, then start the other one on TAG. Never two on the
#                  database. For a migration that rebuilds a table. Callers wait as long as the stop, the migration
#                  and the start take; a request the proxy has held for 90 s is answered 502.
#
# If the new one does not come up: the default way stops it and nothing has changed for anyone; --stop-first
# starts the image that served before in its place, which answers what the proxy held (that image is the one
# the old colour's container has, whatever KE_TAG of deploy/.env says). Either way the script ends
# with status 1 and the new one's log. "Does not come up" is: it has not answered in time, or its container has
# been restarted twice (it exits at start, and waiting longer would not help), or docker would not start it at all.
#
# --stop-first, before it stops anything, has docker make the new one's container without starting it: an image
# or a directory of deploy/.env that is not there, a limit docker does not take, are found out while the old one
# still serves, and the script ends there with nothing changed. What docker refuses only at the start goes the way
# of a new one that does not come up. And when the image before cannot be started in the new one's place either,
# the proxy goes back to the old one, which is started again as it was: the requests held until then are answered
# 502, the ones after it are answered. deploy/.env is as it was, and the same command can be run again.
# When the proxy refuses to be moved, proxy/upstream is put back to the colour it is on, and nothing was changed.
#
# In time: the default way waits 120 s. --stop-first waits until 60 s after the proxy began to hold requests, so
# that the image before is back, and answers them, before the proxy gives up on the first of them at 90 s.
# KE_UPGRADE_WAIT=N makes it N seconds from the start of the new one, in both ways: for a migration that is known
# to run longer, with --stop-first, where the requests held longer than 90 s are answered 502.
#
# --web DIR: the web app is read once, when the application starts, so another version of it is served by starting
# the application again with that directory mounted: the same overlap as above, with the same image unless a TAG
# is given too. If the new one does not come up on DIR (no index.html in it, not readable by KE_UID, not there),
# it is stopped and the one that serves goes on serving the web app it has. KE_WEB_DIR of deploy/.env is written
# where KE_TAG is, after the new one serves, and KE_WEB_DIR_BEFORE beside it: the directory served until then, the
# one to go back to (the same command with that directory).
# --web is refused with --stop-first, and for the one move from the layout before the proxy (which stops first).
# There, when the new image does not come up, the image before is started in its place while callers wait: it
# would have to be started on the web app before as well, and a start that failed because of DIR would look like
# an image that failed, with requests held all the while for a reason the overlap finds out without anyone
# waiting. An upgrade that has to stop first is one move, the web app another: the image first, then --web.
#
# Also the first start (nothing running: starts core-blue and the proxy) and the one move from the layout before
# the proxy, where the service `app` was the application itself: that one is stopped, the proxy takes its name and
# holds what arrives until core-blue answers (a moment in between when nothing listens, once). Before `app` is
# stopped, docker makes core-blue's container and runs the proxy's image once on proxy/Caddyfile: what is missing
# ends the script with nothing changed. After it, when the proxy cannot be started, or neither the new image nor
# the one before answers behind it, the application is started again as `app`, as it was in that layout (the
# service of deploy/layout-before.yml, on the image `app` had), and the script ends with status 1.
#
# Going back to the image before is the same command with its tag.
#
# Interrupted (Ctrl-C, a closed terminal, a reboot): run the same command again, with the same tag. Without a tag
# it would start the image before, because deploy/.env still names that one until an upgrade has succeeded. The
# same for --web: a run with --web that was interrupted is run again with the same --web DIR. Without it the next
# run starts the application on KE_WEB_DIR of deploy/.env, which is still the web app from before: it would go
# back to that one without saying so.
#
# deploy/.env is written once per run, at the end: every line that changes goes into a copy of the file, the copy
# is written to the disk and takes the file's name in one step (same directory, same mode, owner and group). A run that
# ends anywhere before that has left the file as it was, whole. Whether that can be done is asked before anything
# is touched: a deploy/.env that is a symbolic link, or that belongs to an owner and group the one who runs this
# cannot give a file to, is refused there. When the file cannot be written at the end (a disk that is full), the
# switch is done all the same and the script says so, with status 1: the same command again writes it.
#
# Settings, from the environment: KE_UPGRADE_WAIT (seconds to wait for the new one, see above),
# KE_UPGRADE_DRAIN (seconds between moving the proxy and stopping the old one, default 3),
# KE_UPGRADE_LEGACY_STOP (seconds the application of the layout before the proxy is given to stop before it is
# killed, default 10).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
envfile=$here/.env
upstream=$here/proxy/upstream
wait_seconds=${KE_UPGRADE_WAIT:-120}
drain_seconds=${KE_UPGRADE_DRAIN:-3}
legacy_stop_seconds=${KE_UPGRADE_LEGACY_STOP:-10}
# How long the proxy holds a request for an application it cannot connect to: lb_try_duration of proxy/Caddyfile.
hold_seconds=90
# Stop first: the new one has to answer within this many seconds of the proxy beginning to hold requests. What is
# left of hold_seconds is for starting the image before in its place.
stop_first_seconds=60

say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
die() { printf 'upgrade: %s\n' "$*" >&2; exit 1; }

# Every service is in view here, whatever COMPOSE_PROFILES of deploy/.env says: this script names each one it means.
export COMPOSE_PROFILES=blue,green,tools,tunnel
compose() { docker compose -f "$here/docker-compose.yml" --env-file "$envfile" "$@"; }
quiet() { "$@" > /dev/null 2>&1; }

env_get() { sed -n "s/^$1=//p" "$envfile" | tail -n 1; }
# Writes NAME=VALUE lines into deploy/.env, all of them at once: a copy of the file with those lines changed (or
# added at its end), written to the disk, then given the file's name. Nobody reads a file that has some of the
# lines and not the others, and a value is written as it is, whatever characters are in it.
env_write() {
  local copy=$here/.env.upgrade-new line name pair text=
  local -A new=() written=()
  for pair in "$@"; do new[${pair%%=*}]=${pair#*=}; done
  while IFS= read -r line || [ -n "$line" ]; do
    name=${line%%=*}
    if [[ "$line" == *=* ]] && [[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && [ -n "${new[$name]+set}" ]; then
      text+="$name=${new[$name]}"$'\n'
      written[$name]=1
    else
      text+="$line"$'\n'
    fi
  done < "$envfile"
  for pair in "$@"; do
    name=${pair%%=*}
    [ -n "${written[$name]+set}" ] || text+="$pair"$'\n'
  done
  # Each step is asked whether it worked (a disk that is full fails the first that writes): the file keeps its
  # name until a whole copy, with its mode, owner and group, is on the disk.
  if : > "$copy" && chmod --reference="$envfile" "$copy" && chown --reference="$envfile" "$copy" \
    && printf '%s' "$text" > "$copy" && sync "$copy" && mv -f "$copy" "$envfile"; then
    sync "$here" 2> /dev/null || true
    return 0
  fi
  rm -f "$copy" 2> /dev/null || true
  return 1
}
# Asked before anything is touched: can deploy/.env be replaced by a copy that has its owner and its group? It is
# a file of its own (a link would be replaced by a file), and whoever runs this can give a file to that owner.
env_can_be_replaced() {
  local probe=$here/.env.upgrade-new
  [ ! -L "$envfile" ] || die "$envfile is a symbolic link. The upgrade replaces the file by a copy of itself, which would put a file where the link is: make it a file of its own in $here. Nothing was changed"
  [ -w "$envfile" ] && [ -w "$here" ] || die "$envfile, or the directory it is in, cannot be written by $(id -un): the upgrade could not write down what it did. Nothing was changed"
  if ! { : > "$probe" && chown --reference="$envfile" "$probe"; } 2> /dev/null; then
    rm -f "$probe" 2> /dev/null || true
    die "$envfile belongs to $(stat -c %u:%g "$envfile"), and $(id -un) ($(id -u):$(id -g)) cannot give a file to that owner and group: the copy that replaces it at the end would belong to $(id -un). Run this as the file's owner (or as root), or make the file $(id -un)'s. Nothing was changed"
  fi
  rm -f "$probe"
}

# An absolute path that is nothing but a path, as it will stand in deploy/.env: letters, digits and . _ @ + -, no /
# at its end, and no part that is . or .. (deploy/web.sh prune tells directories by the last part of their path).
a_web_dir() { [[ "$1" =~ ^/[A-Za-z0-9._/@+-]*[A-Za-z0-9._@+-]$ ]] && [[ "/$1/" != */./* ]] && [[ "/$1/" != */../* ]]; }

# The colour the proxy sends to, from the file it reads. Empty: there is no such file yet.
live() { [ -f "$upstream" ] && sed -n 's/^to core-\(blue\|green\):8801$/\1/p' "$upstream" | head -n 1 || true; }
# running, exited, restarting, …; empty when the service has no container.
state() { compose ps -a --format '{{.State}}' "$1" 2> /dev/null | head -n 1; }
image_of() { local id; id=$(compose ps -a -q "$1" 2> /dev/null | head -n 1); [ -n "$id" ] && docker inspect --format '{{.Config.Image}}' "$id" || true; }

# The same question the image's health check asks, asked now: does the application in this container answer?
answers() { answers_in "core-$1"; }
answers_in() {
  quiet compose exec -T "$1" node -e "fetch('http://127.0.0.1:8801/v1/meta', { headers: { 'x-forwarded-proto': 'https' }, redirect: 'manual' }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"
}
# How often docker has started this service's container again because it exited (restart: unless-stopped).
restarts() { local id; id=$(compose ps -a -q "$1" 2> /dev/null | head -n 1); [ -n "$id" ] && docker inspect --format '{{.RestartCount}}' "$id" 2> /dev/null || echo 0; }
# Waits for core-$1 until the shell's clock ($SECONDS) says $2. Fails as soon as waiting longer cannot help: the
# container has exited for good, or it has been restarted twice. `why` then says which, for the message.
why=
wait_until_it_answers() {
  local now
  while :; do
    now=$(state "core-$1")
    [ "$now" = running ] && answers "$1" && return 0
    if [ "$now" = exited ]; then why="exited"; return 1; fi
    if [ "$(restarts "core-$1")" -ge 2 ]; then why="keeps exiting at start (restarted $(restarts "core-$1") times)"; return 1; fi
    if [ "$SECONDS" -ge "$2" ]; then why="did not answer in time"; return 1; fi
    sleep 1
  done
}

# Writes the proxy's file. The proxy runs as KE_UID and only has to read it; nothing in it is a secret.
# It says whether the file now names that colour: every caller asks. (It is called where the shell does not end
# the script at a step that fails, inside `if !` and `||`: a file that could not be written, deploy/proxy not
# writable or the disk full, would otherwise pass for one that was, and the proxy would be told to read the old
# one again and be taken to have moved.) The file keeps what it said until the new one is whole.
write_upstream() {
  chmod a+rx "$here/proxy" || true
  chmod a+r "$here/proxy/Caddyfile" || true
  if printf 'to core-%s:8801\n' "$1" > "$upstream.new" && chmod 644 "$upstream.new" && mv -f "$upstream.new" "$upstream" && [ "$(live)" = "$1" ]; then
    return 0
  fi
  rm -f "$upstream.new" 2> /dev/null || true
  return 1
}
not_written() { echo "was not moved: $upstream could not be written (is $here/proxy writable by $(id -un)? is the disk full? what failed is above)"; }
proxy_runs() { [ "$(state app)" = running ] && [[ "$(image_of app)" == caddy:* ]]; }
# Moves the proxy: requests being answered stay where they are, new ones go to the colour named. When the proxy
# does not take it (it refuses to load the file again, or it was not running and cannot be started), the file is
# put back to what it said, or taken away if there was none: the file names the colour the proxy is on, for
# --live, for the next run, and for the proxy itself the next time it starts. `proxy_why` then says what happened.
proxy_why=
point() {
  local on
  on=$(live)
  # Not written: not moved. The proxy is not asked to read anything, and the file says what it said.
  if ! write_upstream "$1"; then proxy_why=$(not_written); return 1; fi
  if proxy_runs; then
    quiet compose exec -T app caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile && return 0
    proxy_why="did not take core-$1 as its upstream (see 'logs app')"
  else
    compose up -d --no-deps app && return 0
    proxy_why="could not be started (what docker said is above)"
  fi
  if [ -n "$on" ]; then write_upstream "$on"; else rm -f "$upstream"; fi || proxy_why="$proxy_why; $upstream could not be put back either and names core-$1, which the proxy is not on"
  return 1
}
through_the_proxy() {
  quiet compose exec -T app wget -q -O /dev/null -T 10 --header 'x-forwarded-proto: https' http://127.0.0.1:8801/v1/meta
}
# Answering in its container is not yet answering callers: the proxy may go on looking for a container for some
# seconds after it is back (a name it could not resolve while the container was stopped). "Answers" is said, on
# every way back, of a request through the proxy that was answered 200, asked until the shell's clock says $1.
answers_through_the_proxy() {
  until through_the_proxy; do
    if [ "$SECONDS" -ge "$1" ]; then why="answers in its container, but no request through the proxy was answered 200 in time (see 'logs app')"; return 1; fi
    sleep 1
  done
}

# COMPOSE_PROFILES of deploy/.env with this colour in place of the other. What else is in it stays; `tunnel` is
# added when the tunnel has a container, so that it is not left out from here on.
profiles_with() {
  local p profiles=$1
  for p in $(env_get COMPOSE_PROFILES | tr ',' ' '); do
    case "$p" in blue | green) ;; *) profiles=$profiles,$p ;; esac
  done
  if [[ ",$profiles," != *,tunnel,* ]] && [ -n "$(state cloudflared)" ]; then profiles=$profiles,tunnel; fi
  echo "$profiles"
}

stop_first=0
tag=
web=
while [ $# -gt 0 ]; do
  arg=$1; shift
  case "$arg" in
    --stop-first) stop_first=1 ;;
    --web)
      [ $# -gt 0 ] || die "--web needs a directory"
      web=$1; shift
      a_web_dir "$web" || die "--web: $web is not an absolute path of letters, digits and . _ @ + - (no / at the end, no part that is . or ..)"
      ;;
    --live) colour=$(live); [ -n "$colour" ] || die "nothing serves yet: $upstream is not there"; echo "core-$colour"; exit 0 ;;
    -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $arg" ;;
    *) [ -z "$tag" ] || die "one tag, not two: $tag and $arg"; tag=$arg ;;
  esac
done

[ -f "$envfile" ] || die "$envfile is not there (copy deploy/compose.env.example)"
[ -f "$here/app.env" ] || die "$here/app.env is not there (copy deploy/app.env.example)"
exec 9> "$here/.upgrade.lock"
flock -n 9 || die "another upgrade is running"
# What the end of this run needs, asked now: the file can be replaced by a copy of itself.
env_can_be_replaced

was=$(env_get KE_TAG)
tag=${tag:-$was}
[ -n "$tag" ] || die "no tag given and KE_TAG of $envfile is empty"
quiet docker image inspect "keepessence-core:$tag" || die "there is no image keepessence-core:$tag on this machine. Build it from a checkout of that commit: KE_TAG=$tag docker compose -f deploy/docker-compose.yml --env-file deploy/.env build core"
export KE_TAG=$tag # what `up` below starts; deploy/.env is changed at the end, when it is true
web_was=$(env_get KE_WEB_DIR)
# With --web the directory served until now is written back, as KE_WEB_DIR_BEFORE, and deploy/web.sh prune goes
# by it: it has to be a path by the same rule as DIR. Empty is in order (nothing to go back to).
if [ -n "$web" ] && [ -n "$web_was" ] && ! a_web_dir "$web_was"; then
  die "KE_WEB_DIR of $envfile is \"$web_was\", which is not an absolute path of letters, digits and . _ @ + - (no / at the end, no part that is . or ..): it could not be kept as the directory to go back to. Correct that line by hand (to the directory that is mounted now: deploy/web.sh list), then run this again. Nothing was changed"
fi
# The same for the web directory: every container started from here on mounts it, and no other is started when
# it is given (stop first is refused below).
if [ -n "$web" ]; then export KE_WEB_DIR=$web; fi

old=$(live)
legacy=0
app_image=$(image_of app)
if [[ "$app_image" == keepessence-core:* ]]; then
  # The layout before the proxy: `app` is the application. It has no claim on the scheduled work and holds the
  # name the proxy needs, so it is stopped first.
  legacy=1; stop_first=1; old=; new=blue
elif [ -z "$old" ]; then
  new=blue
elif [ "$old" = blue ]; then
  new=green
else
  new=blue
fi
if [ -n "$web" ] && [ "$stop_first" = 1 ]; then
  if [ "$legacy" = 1 ]; then die "--web is not for the move from the layout before the proxy, which stops first: make the move, then run --web"; fi
  die "--web and --stop-first do not go together: upgrade the image with --stop-first, then run --web (why: the head of this script)"
fi

# The image before: the one to start in the new one's place when the new one does not come up. It is read from
# the container that serves (core-$old; `app` in the layout before the proxy), not from KE_TAG of deploy/.env:
# that line is what a run without a tag starts, and after a file edited by hand, or copied from elsewhere, it is
# not what runs. Empty when there is no such container: then nothing is known to have served.
before=
if [ "$legacy" = 1 ]; then
  before=${app_image#keepessence-core:}
elif [ -n "$old" ]; then
  old_image=$(image_of "core-$old")
  if [[ "$old_image" == keepessence-core:* ]]; then before=${old_image#keepessence-core:}; fi
fi

# What is said of the colour the proxy is on. It serves only when it runs: after a run that was interrupted, or
# that ended with nothing serving, the proxy is on a colour that does not.
old_runs=0
if [ -n "$old" ]; then
  old_state=$(state "core-$old")
  if [ "$old_state" = running ]; then
    old_runs=1; old_says="core-$old ($before) serves"
    if [ "$before" != "$was" ]; then old_says="$old_says (KE_TAG of deploy/.env says ${was:-nothing}; the container is what counts)"; fi
  else
    old_says="the proxy is on core-$old, which is not running (${old_state:-it has no container}): nothing serves now"
  fi
fi

show_log() { echo "--- the last lines of core-$new:" >&2; compose logs --no-log-prefix --tail 30 "core-$new" >&2 || true; }
start_new() { compose up -d --no-deps --force-recreate "core-$new"; }
# Stop first, and the new image did not come up. The proxy is on core-$new and holds what arrived meanwhile; a
# request it holds stays with core-$new (moving the proxy again would answer it 502). So the image that served
# before is started there, in core-$new: what is held is answered by it.
back_on_the_image_before() {
  local until
  why="has no container to say which image that was"
  [ -n "$before" ] || return 1
  why="is no longer on this machine"
  quiet docker image inspect "keepessence-core:$before" || return 1
  why="could not be started (what docker said is above)"
  KE_TAG=$before compose up -d --no-deps --force-recreate "core-$new" || return 1
  until=$((SECONDS + wait_seconds))
  wait_until_it_answers "$new" "$until" || return 1
  answers_through_the_proxy "$until"
}
# Stop first, and core-$new serves on neither image. The proxy goes back to core-$old (the requests it held for
# core-$new are answered 502 by that; the ones that arrive from then on are held for core-$old), and core-$old is
# started again: the container it was, on the image and the directories it had.
back_on_the_old_one() {
  quiet compose stop "core-$new" || true
  forget_unstarted
  local moved=1 until
  point "$old" || moved=0
  quiet compose start "core-$old" || { why="could not be started again"; return 1; }
  until=$((SECONDS + wait_seconds))
  wait_until_it_answers "$old" "$until" || return 1
  [ "$moved" = 1 ] || { why="answers, but the proxy $proxy_why and is still on core-$new"; return 1; }
  answers_through_the_proxy "$until"
}
# The move from the layout before the proxy, and the layout with the proxy does not come up. The application is
# started again as `app`, as that layout had it: on the image `app` had, with the port of the host.
layout_before() { KE_TAG=${app_image#keepessence-core:} docker compose -f "$here/layout-before.yml" --env-file "$envfile" "$@"; }
back_on_the_layout_before() {
  local until
  quiet compose stop core-blue || true
  forget_unstarted
  quiet compose stop -t 2 app || true
  why="could not be started again as app (what docker said is above)"
  layout_before up -d --no-deps --force-recreate app || return 1
  rm -f "$upstream" # no proxy reads it now, and --live would name a colour
  until=$((SECONDS + wait_seconds))
  until [ "$(state app)" = running ] && answers_in app; do
    if [ "$SECONDS" -ge "$until" ]; then why="was started again as app and did not answer in time"; return 1; fi
    sleep 1
  done
}
# The container of core-$new that was made (by can_be_made, or by a start docker refused) and never started,
# when the run ends without it: it is removed. It has no log and never starts by itself, but `ps -a` would show
# a core-$new "created" that nothing accounts for. One that was started stays, stopped: its log says why it did
# not come up.
forget_unstarted() { [ "$(state "core-$new")" != created ] || quiet compose rm -f "core-$new" || true; }
# Asked before anything is stopped: docker makes core-$new's container on $tag and does not start it. What it
# says when it refuses is shown.
can_be_made() {
  local said
  if ! said=$(compose up --no-start --no-deps --force-recreate "core-$new" 2>&1); then
    printf '%s\n' "$said" >&2
    return 1
  fi
}
# The same for the proxy, which cannot have a container while `app` is the application: its image is run once
# (fetched first if it is not on this machine) and reads proxy/Caddyfile with the upstream just written.
proxy_can_be_made() {
  local said
  if ! said=$(compose run --rm --no-deps -T app caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1); then
    printf '%s\n' "$said" >&2
    return 1
  fi
}

if [ -z "$old" ] && [ "$legacy" = 0 ]; then
  say "nothing serves yet: starting core-$new on $tag, then the proxy"
  start_new
  if ! wait_until_it_answers "$new" $((SECONDS + wait_seconds)); then
    show_log
    die "core-$new on $tag $why. It is left as it is, to be looked at; the proxy was not started"
  fi
  point "$new" || die "core-$new on $tag answers, but the proxy $proxy_why. core-$new is left running; nothing goes to it. The same command again starts the proxy"
elif [ "$stop_first" = 1 ]; then
  can_be_made || die "docker would not make core-$new on $tag (what it said is above; a directory of deploy/.env that is not there reads \"bind source path does not exist\"). Nothing was stopped and nothing was changed${old:+: $old_says}"
  failed=
  if [ "$legacy" = 1 ]; then
    write_upstream "$new" || { forget_unstarted; die "the proxy $(not_written). Nothing was stopped: app ($app_image) serves as before"; }
    proxy_can_be_made || { rm -f "$upstream"; forget_unstarted; die "the proxy could not be run on deploy/proxy/Caddyfile (what docker said is above). Nothing was stopped: app ($app_image) serves as before"; }
    say "the layout before the proxy (app is $app_image): stopping it, the proxy takes its place and holds requests, core-$new starts on $tag"
    # Nothing listens from here until the proxy is up, so this stop is not given the 40 s of the compose file: an
    # image of that layout can wait that long for connections that are never idle, and is killed then anyway.
    compose stop -t "$legacy_stop_seconds" app
    if ! compose up -d --no-deps app; then
      if back_on_the_layout_before; then
        die "the proxy could not be started (what docker said is above). The application runs again as app ($app_image), as before this run, and answers; nothing listened in between, and deploy/.env is unchanged"
      fi
      die "the proxy could not be started (what docker said is above), and the application $why. NOTHING SERVES. See 'logs app'"
    fi
    held_since=$SECONDS
  else
    say "$old_says. Stop first: the proxy holds requests for core-$new, core-$old stops, core-$new starts on $tag"
    if ! point "$new"; then
      forget_unstarted
      die "the proxy $proxy_why. Nothing was stopped and nothing was changed: $old_says"
    fi
    held_since=$SECONDS
    compose stop "core-$old"
  fi
  if ! start_new; then
    failed="could not be started (what docker said is above)"
  else
    # Not past the moment the proxy gives up on the first request it holds, less the time the image before needs
    # to take over. An operator who set KE_UPGRADE_WAIT has said how long this start may take.
    if [ -n "${KE_UPGRADE_WAIT:-}" ]; then until=$((SECONDS + wait_seconds)); else until=$((held_since + stop_first_seconds)); fi
    if ! wait_until_it_answers "$new" "$until"; then
      failed=$why
      show_log
    fi
  fi
  if [ -n "$failed" ]; then
    if back_on_the_image_before; then
      # The colour that serves now, and the image it is on when deploy/.env named another: a run without a tag
      # starts KE_TAG, and that has to be what serves.
      back=("COMPOSE_PROFILES=$(profiles_with "$new")"); tag_says="KE_TAG is unchanged"
      if [ "$before" != "$was" ]; then back+=("KE_TAG=$before"); tag_says="KE_TAG of deploy/.env, which said ${was:-nothing}, now says $before"; fi
      env_write "${back[@]}" || { tag_says="deploy/.env could not be written"; echo "upgrade: deploy/.env could not be written (is the disk full?): it still names the other colour. Set these lines by hand: ${back[*]}" >&2; }
      die "core-$new on $tag $failed. core-$new now runs the image that served before ($before) and answers, $((SECONDS - held_since)) s after the proxy began to hold requests (it answers 502 to one it has held for $hold_seconds s); $tag_says. If $tag ran a migration before it failed, $before is now on the changed database"
    fi
    if [ -n "$before" ]; then second="and on $before it $why"; else second="and the image before $why"; fi
    if [ -n "$old" ]; then
      if back_on_the_old_one; then
        if [ "$old_runs" = 1 ]; then stopped_for="$((SECONDS - held_since)) s after it stopped"; else stopped_for="though it was not running when this began"; fi
        die "core-$new on $tag $failed, $second. The proxy is back on core-$old, which is started again as it was and answers, $stopped_for; the requests held meanwhile were answered 502. deploy/.env is unchanged. If $tag ran a migration before it failed, core-$old is now on the changed database"
      fi
      die "core-$new on $tag $failed, $second. The proxy was sent back to core-$old, and core-$old $why. NOTHING SERVES. See 'logs core-$old' and 'logs core-$new'"
    fi
    if [ "$legacy" = 1 ]; then
      if back_on_the_layout_before; then
        die "core-$new on $tag $failed, $second. The application runs again as app ($app_image), in the layout before the proxy, and answers; the requests the proxy held were cut off. deploy/.env is unchanged. If $tag ran a migration before it failed, it is now on the changed database"
      fi
      die "core-$new on $tag $failed, $second; as app, in the layout before the proxy, it $why. NOTHING SERVES. See 'logs app' and 'logs core-$new'"
    fi
    die "core-$new on $tag $failed, $second. NOTHING SERVES: the proxy holds requests for core-$new. See 'logs core-$new'"
  fi
else
  say "$old_says. Starting core-$new on $tag beside it"
  if [ -n "$web" ]; then say "core-$new is given the web app of $web (core-$old has ${web_was:-none})"; fi
  # docker refuses to start it at all (the directory to mount is not there, for one): its own words are above.
  if ! start_new; then
    quiet compose stop "core-$new" || true
    forget_unstarted
    refused="core-$new could not be started on $tag${web:+ with the web app of $web} (what docker said is above; a directory that is not there reads \"bind source path does not exist\")"
    if [ "$old_runs" = 1 ]; then
      die "$refused. core-$old ($before) served all along; nothing was changed"
    fi
    die "$refused. core-$old was not running when this began and still is not: NOTHING SERVES, as before this run"
  fi
  if ! wait_until_it_answers "$new" $((SECONDS + wait_seconds)); then
    show_log
    quiet compose stop "core-$new" || true
    if [ "$old_runs" = 1 ]; then
      die "core-$new on $tag $why and is stopped. core-$old ($before) served all along; nothing was changed"
    fi
    die "core-$new on $tag $why and is stopped. core-$old was not running when this began and still is not: NOTHING SERVES, as before this run"
  fi
  say "core-$new answers: moving the proxy to it"
  if ! point "$new"; then
    quiet compose stop "core-$new" || true
    if [ "$old_runs" = 1 ]; then
      die "core-$new on $tag answers, but the proxy $proxy_why. core-$new is stopped again. core-$old ($before) served all along; nothing was changed"
    fi
    die "core-$new on $tag answers, but the proxy $proxy_why. core-$new is stopped again. core-$old was not running when this began and still is not: NOTHING SERVES, as before this run"
  fi
  sleep "$drain_seconds"
  say "stopping core-$old (it finishes what it is answering)"
  compose stop "core-$old"
fi

through_the_proxy || die "the proxy is on core-$new, but a request through it was not answered 200: see 'logs app' and 'logs core-$new'"
# A container of core-$old that was made and never started: a run that was killed after the proxy was moved to that
# colour and before the colour was started left it, and this run took it for the colour the proxy was on. It never
# ran, has no log and is no way back (the way back is a container that served): it is removed, like the new
# colour's on the ways back, so that `ps -a` shows nothing that nothing accounts for.
if [ -n "$old" ] && [ "$(state "core-$old")" = created ]; then quiet compose rm -f "core-$old" || true; fi

# deploy/.env says what is true now: the tag, which colour `up`, `ps`, `stop` and `logs` mean, and, when this run
# changed it, the web directory, with the one served before it.
profiles=$(profiles_with "$new")
lines=("KE_TAG=$tag" "COMPOSE_PROFILES=$profiles")
if [ -n "$web" ]; then
  if [ "$web" != "$web_was" ] && [ -n "$web_was" ]; then lines+=("KE_WEB_DIR_BEFORE=$web_was"); fi
  lines+=("KE_WEB_DIR=$web")
fi
# The switch is done by now, whatever becomes of the file.
env_write "${lines[@]}" || die "THE SWITCH IS DONE: core-$new serves keepessence-core:$tag${web:+ with the web app of $web}${old:+, and core-$old is stopped}. But deploy/.env could not be written (is the disk full? what failed is above), so it still says what was true before: ${lines[*]} are not in it. Make room, then run the same command again: it switches once more, to the same image${web:+ and web app}, and writes the file"
if [ -n "$web" ]; then
  say "done: core-$new serves keepessence-core:$tag with the web app of $web (deploy/.env: KE_TAG=$tag, COMPOSE_PROFILES=$profiles, KE_WEB_DIR=$web)"
else
  say "done: core-$new serves keepessence-core:$tag (deploy/.env: KE_TAG=$tag, COMPOSE_PROFILES=$profiles)"
fi
