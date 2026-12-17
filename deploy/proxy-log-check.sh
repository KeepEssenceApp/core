#!/usr/bin/env bash
# Checks the proxy's access log on this machine, with requests that are made up (deploy/README.md, "代理的访问日志").
#
#   deploy/proxy-log-check.sh            one line for each thing checked; status 0 when all of them hold
#   deploy/proxy-log-check.sh --show     the same, and prints the lines the made-up requests left in the log
#
# It runs the proxy as docker-compose.yml has it (the same image, user, read-only root, mounts) on proxy/Caddyfile,
# sends it requests whose query strings, headers and bodies carry strings that begin with MADEUP-, and reads what
# was written: each line holds the six things the Caddyfile names and nothing else, none of those strings is in
# the log or in the container's own output, and the file can be read by the proxy's user only.
# One number of the Caddyfile is another in the copy it runs on: the proxy holds a request for an application it
# cannot reach for 2 s, not 90 s, so that the request it answers 502 itself does not take a minute and a half.
# To be run again whenever the proxy's image or its `log` block changes. It takes about a quarter of a minute.
#
# Everything it starts is its own: a compose project of another name, from a copy of the two files in a temporary
# directory, with an .env of made-up values, a port of the host that docker picks, a volume for the log, and for
# the application a second Caddy that answers 200 to everything. It does not read or write deploy/.env,
# deploy/proxy/upstream or the deployment's log directory, and no container of the deployment is touched. What it
# made is removed when it ends, however it ends. No address, account or credential in it is real.
# Needs docker with the compose plugin, and the proxy's image (fetched when it is not on this machine).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
show=0
for arg in "$@"; do
  case "$arg" in
    --show) show=1 ;;
    -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) echo "proxy-log-check: unknown option $arg" >&2; exit 2 ;;
  esac
done

image=$(sed -n 's/^    image: \(caddy:[^ ]*\)$/\1/p' "$here/docker-compose.yml" | head -n 1)
[ -n "$image" ] || { echo "proxy-log-check: the proxy's image is not named in $here/docker-compose.yml" >&2; exit 2; }
project=ke-proxy-log-check-$$
volume=$project-log
work=$(mktemp -d)
failed=0

compose() { docker compose -f "$work/deploy/docker-compose.yml" --env-file "$work/deploy/.env" "$@"; }
clean() {
  docker rm -f "$project-core" > /dev/null 2>&1 || true
  compose down --remove-orphans > /dev/null 2>&1 || true
  docker volume rm "$volume" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap clean EXIT
ok() { printf 'ok    %s\n' "$1"; }
no() { printf 'FAIL  %s\n' "$1"; failed=1; }
check() { if [ "$1" = "$2" ]; then ok "$3"; else no "$3 (is: $1; should be: $2)"; fi; }
# As root, with the log directory read-only: what is in it, as the host sees it.
in_log_dir() { docker run --rm --network none --user 0 -v "$volume:/log:ro" "$image" sh -c "$1"; }
# From another container on the proxy's network, the way the tunnel's container reaches it.
ask() { docker run --rm --network "${project}_default" "$image" curl -sS -o /dev/null -w '%{http_code}' "$@"; }

# The copy the check runs on: readable by the uid the proxy runs as, like deploy/proxy of a checkout.
mkdir -p "$work/deploy/proxy"
cp "$here/docker-compose.yml" "$work/deploy/docker-compose.yml"
sed 's/^\(\t\tlb_try_duration\) 90s$/\1 2s/' "$here/proxy/Caddyfile" > "$work/deploy/proxy/Caddyfile"
[ "$(diff "$here/proxy/Caddyfile" "$work/deploy/proxy/Caddyfile" | grep -c '^[<>]')" = 2 ] \
  || { echo "proxy-log-check: lb_try_duration 90s is not in $here/proxy/Caddyfile as one line: the copy would hold a request as long as the original" >&2; exit 2; }
printf 'to core-blue:8801\n' > "$work/deploy/proxy/upstream"
chmod a+rx "$work" "$work/deploy" "$work/deploy/proxy"
chmod a+r "$work/deploy/proxy/Caddyfile" "$work/deploy/proxy/upstream"

# The log directory: a volume, so that it is a directory of the machine docker runs on (also where docker is in a
# virtual machine), given to 10001:10001 with mode 0700 as the steps say for the deployment's.
docker volume create "$volume" > /dev/null
docker run --rm --network none --user 0 -v "$volume:/log" "$image" sh -c 'chown 10001:10001 /log && chmod 700 /log'
cat > "$work/deploy/.env" << EOF
COMPOSE_PROJECT_NAME=$project
KE_TAG=none
KE_UID=10001
KE_GID=10001
KE_DATA_DIR=$work
KE_WEB_DIR=$work
KE_BACKUP_DIR=$work
KE_PROXY_LOG_DIR=$(docker volume inspect --format '{{.Mountpoint}}' "$volume")
KE_PORT=0
EOF

compose up -d --no-deps app > /dev/null 2>&1 || { compose up -d --no-deps app; exit 1; }
docker run -d --name "$project-core" --network "${project}_default" --network-alias core-blue "$image" \
  caddy respond --listen :8801 --body made-up --header 'Set-Cookie: made_up=MADEUP-SETCOOKIE-5d1c' > /dev/null
proxy=$(compose ps -q app)
for _ in $(seq 1 30); do
  compose exec -T app wget -q -O /dev/null -T 2 --header 'x-forwarded-proto: https' http://127.0.0.1:8801/v1/meta 2> /dev/null && break
  sleep 1
done

agent='ke-proxy-log-check/1 (made up)'
# 203.0.113.0/24 is a range kept for documentation (RFC 5737): nobody's address.
from=203.0.113.77
check "$(ask -A "$agent" -H "Cf-Connecting-IP: $from" 'http://app:8801/oauth/authorize?client_id=made-up&state=MADEUP-QUERY-STATE-22aa&code_challenge=MADEUP-QUERY-CHALLENGE-91c4')" 200 "sent: a request with a query string"
check "$(ask -A "$agent" -H "Cf-Connecting-IP: $from" -H 'Authorization: Bearer MADEUP-BEARER-TOKEN-7e2b' -H 'Cookie: made_up=MADEUP-COOKIE-33fd' \
  -H 'Referer: https://made-up.example/back?code=MADEUP-REFERER-CODE-6a0e' -H 'X-Made-Up: MADEUP-HEADER-0b9d' 'http://app:8801/v1/items')" 200 "sent: a request with Authorization, Cookie, Referer and a header of its own"
check "$(ask -A "$agent" -H "Cf-Connecting-IP: $from" -X POST -H 'Content-Type: application/x-www-form-urlencoded' \
  --data 'grant_type=authorization_code&code=MADEUP-BODY-CODE-48aa&client_secret=MADEUP-BODY-SECRET-c1d7&code_verifier=MADEUP-BODY-VERIFIER-e5f0' 'http://app:8801/oauth/token')" 200 "sent: POST /oauth/token with a form body"
check "$(ask -A "$agent" 'http://app:8801/v1/meta?probe=MADEUP-QUERY-NOCF-10ab')" 200 "sent: a request without Cf-Connecting-IP, to /v1/meta, from another container"
# What the container's health check and deploy/upgrade.sh ask, from where they ask it.
compose exec -T app wget -q -O /dev/null -T 4 --header 'x-forwarded-proto: https' 'http://127.0.0.1:8801/v1/meta' && ok "sent: the health check's own request, from inside the proxy's container"
# The application goes away: the proxy holds the next request (2 s here), then answers 502 itself.
docker rm -f "$project-core" > /dev/null
check "$(ask --max-time 30 -A "$agent" -H "Cf-Connecting-IP: $from" -H 'X-Made-Up: MADEUP-HEADER-502-9e1a' 'http://app:8801/v1/items?cursor=MADEUP-QUERY-502-3b3b')" 502 "sent: a request the proxy answers 502 itself, the application being gone"
sleep 1

log=$(in_log_dir 'cat /log/access.log')
peer=$(docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' "${project}_default")
# A line is these six in this order and nothing else; an address is digits, dots, colons and a-f.
shape='^\{"ts":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z","status":[0-9]{3},"peer":"[0-9a-f.:]+","cf_connecting_ip":"[0-9a-f.:,]*","user_agent":"([^"\\]|\\.)*","path":"([^"\\]|\\.)*"\}$'
check "$(printf '%s\n' "$log" | grep -c .)" 5 "the log has one line for each of those requests, and none for the health check's"
check "$(printf '%s\n' "$log" | grep -c -v -E "$shape" || true)" 0 "every line is ts, status, peer, cf_connecting_ip, user_agent, path: nothing else"
line() { printf '%s\n' "$log" | sed -n "${1}p" | sed -E 's/^\{"ts":"[^"]*",//; s/"peer":"[^"]*",//'; }
check "$(line 1)" "\"status\":200,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"/oauth/authorize\"}" "the request with a query string: the path, no query; the origin is Cf-Connecting-IP's value"
check "$(line 2)" "\"status\":200,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"/v1/items\"}" "the request with Authorization and Cookie: the path, no header but the two"
check "$(line 3)" "\"status\":200,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"/oauth/token\"}" "POST /oauth/token: the path, nothing of the body"
check "$(line 4)" "\"status\":200,\"cf_connecting_ip\":\"\",\"user_agent\":\"$agent\",\"path\":\"/v1/meta\"}" "without Cf-Connecting-IP: the field is empty, and /v1/meta from elsewhere is written"
check "$(line 5)" "\"status\":502,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"/v1/items\"}" "the proxy's own 502: the same six, no query"
check "$(docker logs "$proxy" 2>&1 | grep -c '"status":502' || true)" 1 "the container's own output has its line about that 502"
check "$(printf '%s\n' "$log" | grep -c -E '"peer":"(127\.0\.0\.1|::1)"' || true)" 0 "no line is from the container's own 127.0.0.1"
check "$(in_log_dir 'cat /log/* | grep -c MADEUP || true')" 0 "none of the made-up strings is anywhere in the log directory"
check "$(docker logs "$proxy" 2>&1 | grep -c MADEUP || true)" 0 "none of them is in the container's own output (docker's log of it)"
check "$(docker logs "$proxy" 2>&1 | grep -c -E '"(path|user_agent|cf_connecting_ip)":' || true)" 0 "no line of the access log is in the container's own output"
check "$(in_log_dir 'stat -c "%a %u:%g" /log /log/access.log' | tr '\n' ' ')" "700 10001:10001 600 10001:10001 " "the directory is 0700 and the file 0600, both the proxy's user's"
[ "$show" = 0 ] || { echo "the lines (made-up requests; the network of this run is $peer):"; printf '%s\n' "$log"; }

if [ "$failed" = 0 ]; then echo "proxy-log-check: all hold, on $image"; else echo "proxy-log-check: NOT all hold, on $image" >&2; fi
exit "$failed"
