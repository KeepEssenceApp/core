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
#                  and the start take; past 90 s the proxy answers 502.
#
# If the new one does not come up: the default way stops it and nothing has changed for anyone; --stop-first
# starts the image that served before in its place, which answers what the proxy held. Either way the script ends
# with status 1 and the new one's log.
#
# Also the first start (nothing running: starts core-blue and the proxy) and the one move from the layout before
# the proxy, where the service `app` was the application itself: that one is stopped, the proxy takes its name and
# holds what arrives until core-blue answers (a moment in between when nothing listens, once).
#
# Going back to the image before is the same command with its tag.
#
# Settings, from the environment: KE_UPGRADE_WAIT (seconds to wait for the new one, default 120),
# KE_UPGRADE_DRAIN (seconds between moving the proxy and stopping the old one, default 3).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
envfile=$here/.env
upstream=$here/proxy/upstream
wait_seconds=${KE_UPGRADE_WAIT:-120}
drain_seconds=${KE_UPGRADE_DRAIN:-3}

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
answers() {
  quiet compose exec -T "core-$1" node -e "fetch('http://127.0.0.1:8801/v1/meta', { headers: { 'x-forwarded-proto': 'https' }, redirect: 'manual' }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"
}
wait_until_it_answers() {
  local i
  for ((i = 0; i < wait_seconds; i++)); do
    [ "$(state "core-$1")" = running ] && answers "$1" && return 0
    [ "$(state "core-$1")" = exited ] && return 1
    sleep 1
  done
  return 1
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
if [[ "$(image_of app)" == keepessence-core:* ]]; then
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

show_log() { echo "--- the last lines of core-$new:" >&2; compose logs --no-log-prefix --tail 30 "core-$new" >&2 || true; }
start_new() { compose up -d --no-deps --force-recreate "core-$new"; }
# Stop first, and the new image did not come up. The proxy is on core-$new and holds what arrived meanwhile; a
# request it holds stays with core-$new (moving the proxy again would answer it 502). So the image that served
# before is started there, in core-$new: what is held is answered by it.
back_on_the_image_before() {
  [ -n "$was" ] && quiet docker image inspect "keepessence-core:$was" || return 1
  KE_TAG=$was compose up -d --no-deps --force-recreate "core-$new" && wait_until_it_answers "$new"
}

if [ -z "$old" ] && [ "$legacy" = 0 ]; then
  say "nothing serves yet: starting core-$new on $tag, then the proxy"
  start_new
  if ! wait_until_it_answers "$new"; then
    show_log
    die "core-$new on $tag did not answer within $wait_seconds s. It is left as it is, to be looked at; the proxy was not started"
  fi
  point "$new"
elif [ "$stop_first" = 1 ]; then
  if [ "$legacy" = 1 ]; then
    say "the layout before the proxy (app is keepessence-core:$was): stopping it, the proxy takes its place and holds requests, core-$new starts on $tag"
    write_upstream "$new"
    compose stop app
    compose up -d --no-deps app
  else
    say "core-$old ($was) serves. Stop first: the proxy holds requests for core-$new, core-$old stops, core-$new starts on $tag"
    point "$new"
    compose stop "core-$old"
  fi
  start_new
  if ! wait_until_it_answers "$new"; then
    show_log
    if back_on_the_image_before; then
      env_set COMPOSE_PROFILES "$(profiles_with "$new")"
      die "core-$new on $tag did not answer within $wait_seconds s. core-$new now runs the image that served before ($was) and answers; KE_TAG is unchanged. If $tag ran a migration before it failed, $was is now on the changed database"
    fi
    if [ -n "$old" ]; then
      quiet compose stop "core-$new" || true
      point "$old"
      KE_TAG=$was compose start "core-$old"
      die "core-$new did not answer within $wait_seconds s, neither on $tag nor on $was. The proxy is back on core-$old, which is started again as it was; requests held meanwhile were answered 502"
    fi
    die "core-$new did not answer within $wait_seconds s, neither on $tag nor on $was. NOTHING SERVES: the proxy holds requests for core-$new. See 'logs core-$new'"
  fi
else
  say "core-$old ($was) serves. Starting core-$new on $tag beside it"
  start_new
  if ! wait_until_it_answers "$new"; then
    show_log
    quiet compose stop "core-$new" || true
    die "core-$new on $tag did not answer within $wait_seconds s and is stopped. core-$old ($was) served all along; nothing was changed"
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
