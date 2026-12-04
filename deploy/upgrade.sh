#!/usr/bin/env bash
# Replaces the running application with another image, behind the proxy (deploy/README.md, "升级").
#
#   deploy/upgrade.sh [--stop-first] [TAG]     TAG: the image keepessence-core:TAG, built before (default: KE_TAG
#                                              of deploy/.env, which starts the same image again: after a change
#                                              of deploy/app.env or of the web directory)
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
# starts the image that served before in its place, which answers what the proxy held. Either way the script ends
# with status 1 and the new one's log. "Does not come up" is: it has not answered in time, or its container has
# been restarted twice (it exits at start, and waiting longer would not help), or docker would not start it at all.
#
# --stop-first, before it stops anything, has docker make the new one's container without starting it: an image
# or a directory of deploy/.env that is not there, a limit docker does not take, are found out while the old one
# still serves, and the script ends there with nothing changed. What docker refuses only at the start goes the way
# of a new one that does not come up. And when the image before cannot be started in the new one's place either,
# the proxy goes back to the old one, which is started again as it was: the requests held until then are answered
# 502, the ones after it are answered. deploy/.env is as it was, and the same command can be run again.
#
# In time: the default way waits 120 s. --stop-first waits until 60 s after the proxy began to hold requests, so
# that the image before is back, and answers them, before the proxy gives up on the first of them at 90 s.
# KE_UPGRADE_WAIT=N makes it N seconds from the start of the new one, in both ways: for a migration that is known
# to run longer, with --stop-first, where the requests held longer than 90 s are answered 502.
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
# it would start the image before, because deploy/.env still names that one until an upgrade has succeeded.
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
env_set() {
  if grep -q "^$1=" "$envfile"; then sed -i "s|^$1=.*|$1=$2|" "$envfile"; else printf '%s=%s\n' "$1" "$2" >> "$envfile"; fi
}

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
write_upstream() {
  chmod a+rx "$here/proxy"; chmod a+r "$here/proxy/Caddyfile"
  printf 'to core-%s:8801\n' "$1" > "$upstream.new"
  chmod 644 "$upstream.new"
  mv "$upstream.new" "$upstream"
}
proxy_runs() { [ "$(state app)" = running ] && [[ "$(image_of app)" == caddy:* ]]; }
# Moves the proxy: requests being answered stay where they are, new ones go to the colour named.
point() {
  write_upstream "$1"
  if proxy_runs; then
    quiet compose exec -T app caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile || die "the proxy did not take the new upstream (core-$1): see 'logs app'"
  else
    compose up -d --no-deps app
  fi
}
through_the_proxy() {
  quiet compose exec -T app wget -q -O /dev/null -T 10 --header 'x-forwarded-proto: https' http://127.0.0.1:8801/v1/meta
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
for arg in "$@"; do
  case "$arg" in
    --stop-first) stop_first=1 ;;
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

was=$(env_get KE_TAG)
tag=${tag:-$was}
[ -n "$tag" ] || die "no tag given and KE_TAG of $envfile is empty"
quiet docker image inspect "keepessence-core:$tag" || die "there is no image keepessence-core:$tag on this machine. Build it from a checkout of that commit: KE_TAG=$tag docker compose -f deploy/docker-compose.yml --env-file deploy/.env build core"
export KE_TAG=$tag # what `up` below starts; deploy/.env is changed at the end, when it is true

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

# What is said of the colour the proxy is on. It serves only when it runs: after a run that was interrupted, or
# that ended with nothing serving, the proxy is on a colour that does not.
old_runs=0
if [ -n "$old" ]; then
  old_state=$(state "core-$old")
  if [ "$old_state" = running ]; then
    old_runs=1; old_says="core-$old ($was) serves"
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
  why="has no image to be started on"
  [ -n "$was" ] && quiet docker image inspect "keepessence-core:$was" || return 1
  why="could not be started (what docker said is above)"
  KE_TAG=$was compose up -d --no-deps --force-recreate "core-$new" && wait_until_it_answers "$new" $((SECONDS + wait_seconds))
}
# Stop first, and core-$new serves on neither image. The proxy goes back to core-$old (the requests it held for
# core-$new are answered 502 by that; the ones that arrive from then on are held for core-$old), and core-$old is
# started again: the container it was, on the image and the directories it had.
back_on_the_old_one() {
  quiet compose stop "core-$new" || true
  local moved=1
  (point "$old") || moved=0
  quiet compose start "core-$old" || { why="could not be started again"; return 1; }
  wait_until_it_answers "$old" $((SECONDS + wait_seconds)) || return 1
  [ "$moved" = 1 ] || { why="answers, but the proxy did not take it as its upstream (see 'logs app')"; return 1; }
}
# The move from the layout before the proxy, and the layout with the proxy does not come up. The application is
# started again as `app`, as that layout had it: on the image `app` had, with the port of the host.
layout_before() { KE_TAG=${app_image#keepessence-core:} docker compose -f "$here/layout-before.yml" --env-file "$envfile" "$@"; }
back_on_the_layout_before() {
  local until
  quiet compose stop core-blue || true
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
  point "$new"
elif [ "$stop_first" = 1 ]; then
  can_be_made || die "docker would not make core-$new on $tag (what it said is above; a directory of deploy/.env that is not there reads \"bind source path does not exist\"). Nothing was stopped and nothing was changed${old:+: $old_says}"
  failed=
  if [ "$legacy" = 1 ]; then
    write_upstream "$new"
    proxy_can_be_made || { rm -f "$upstream"; die "the proxy could not be run on deploy/proxy/Caddyfile (what docker said is above). Nothing was stopped: app ($app_image) serves as before"; }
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
    point "$new"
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
      env_set COMPOSE_PROFILES "$(profiles_with "$new")"
      die "core-$new on $tag $failed. core-$new now runs the image that served before ($was) and answers, $((SECONDS - held_since)) s after the proxy began to hold requests (it answers 502 to one it has held for $hold_seconds s); KE_TAG is unchanged. If $tag ran a migration before it failed, $was is now on the changed database"
    fi
    before=$why
    if [ -n "$old" ]; then
      if back_on_the_old_one; then
        die "core-$new on $tag $failed, and on $was it $before. The proxy is back on core-$old, which is started again as it was and answers, $((SECONDS - held_since)) s after it stopped; the requests held meanwhile were answered 502. deploy/.env is unchanged. If $tag ran a migration before it failed, core-$old is now on the changed database"
      fi
      die "core-$new on $tag $failed, and on $was it $before. The proxy was sent back to core-$old, and core-$old $why. NOTHING SERVES. See 'logs core-$old' and 'logs core-$new'"
    fi
    if [ "$legacy" = 1 ]; then
      if back_on_the_layout_before; then
        die "core-$new on $tag $failed, and on $was it $before. The application runs again as app ($app_image), in the layout before the proxy, and answers; the requests the proxy held were cut off. deploy/.env is unchanged. If $tag ran a migration before it failed, it is now on the changed database"
      fi
      die "core-$new on $tag $failed, and on $was it $before; as app, in the layout before the proxy, it $why. NOTHING SERVES. See 'logs app' and 'logs core-$new'"
    fi
    die "core-$new on $tag $failed, and on $was it $before. NOTHING SERVES: the proxy holds requests for core-$new. See 'logs core-$new'"
  fi
else
  say "$old_says. Starting core-$new on $tag beside it"
  start_new
  if ! wait_until_it_answers "$new" $((SECONDS + wait_seconds)); then
    show_log
    quiet compose stop "core-$new" || true
    if [ "$old_runs" = 1 ]; then
      die "core-$new on $tag $why and is stopped. core-$old ($was) served all along; nothing was changed"
    fi
    die "core-$new on $tag $why and is stopped. core-$old was not running when this began and still is not: NOTHING SERVES, as before this run"
  fi
  say "core-$new answers: moving the proxy to it"
  point "$new"
  sleep "$drain_seconds"
  say "stopping core-$old (it finishes what it is answering)"
  compose stop "core-$old"
fi

through_the_proxy || die "the proxy is on core-$new, but a request through it was not answered 200: see 'logs app' and 'logs core-$new'"

# deploy/.env says what is true now: the tag, and which colour `up`, `ps`, `stop` and `logs` mean.
profiles=$(profiles_with "$new")
env_set KE_TAG "$tag"
env_set COMPOSE_PROFILES "$profiles"
say "done: core-$new serves keepessence-core:$tag (deploy/.env: KE_TAG=$tag, COMPOSE_PROFILES=$profiles)"
