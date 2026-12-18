#!/usr/bin/env bash
# Checks the proxy's access log on this machine, with requests that are made up (deploy/README.md, "代理的访问日志").
#
#   deploy/proxy-log-check.sh            one line for each thing checked; status 0 when all of them hold
#   deploy/proxy-log-check.sh --show     the same, and prints the lines the made-up requests left in the log, and
#                                        the made-up files of other days with the age of their oldest line
#
# It runs the proxy as docker-compose.yml has it (the same image, user, read-only root, mounts) on proxy/Caddyfile
# and reads what was written. Three things:
#   - what a line holds: requests whose query strings, headers and bodies carry strings that begin with MADEUP-.
#     Each line holds the six things the Caddyfile names and nothing else, and none of those strings is in the log
#     or in the container's own output;
#   - a credential in the path: made-up ones, for each kind of address the Caddyfile names, each in every spelling
#     (case, slashes, percent-encoding, `..`, `\`, no ending, more after it, very long). The line has the fixed
#     word in its place, a path that leaves a credential's place by `..` is written as where it leads, and what
#     was sent is in none of: the log, the files rolled off it, the container's output;
#   - how long a line is kept: made-up files of other days whose lines carry their own times, a roll, and then
#     every line that is left is read: none of a file of one day is older than 13 x 24 h, so none passes 14 x 24 h
#     before the next daily roll. The two cases in which the proxy does not keep to that are shown too, as `known`.
# Two numbers of the Caddyfile are others in the copy it runs on: the proxy holds a request for an application it
# cannot reach for 2 s, not 90 s, so that the requests it answers 502 itself do not take minutes; and the log is
# rolled at 1 MiB, not 100 MiB, so that a roll can be had by writing 1 MiB. How long a file is kept is as it is.
# To be run again whenever the proxy's image or its `log` block changes. It takes about half a minute.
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
# How long a rolled-off file is kept, as the Caddyfile has it: whole days.
keep=$(sed -n 's/^\t\t\troll_keep_for \([0-9][0-9]*\)d$/\1/p' "$here/proxy/Caddyfile")
[ -n "$keep" ] || { echo "proxy-log-check: roll_keep_for is not in $here/proxy/Caddyfile as one line, a number of days (11d)" >&2; exit 2; }
project=ke-proxy-log-check-$$
volume=$project-log
work=$(mktemp -d)
failed=0
day=86400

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
# Something the proxy does NOT keep to, looked at all the same: it is as deploy/README.md says, or this is a FAIL.
known() { printf 'known %s\n' "$1"; }
check() { if [ "$1" = "$2" ]; then ok "$3"; else no "$3 (is: $1; should be: $2)"; fi; }
# As root, with the log directory read-only: what is in it, as the host sees it.
in_log_dir() { docker run --rm --network none --user 0 -v "$volume:/log:ro" -v "$work/tools:/tools:ro" "$image" sh -c "$1"; }
# From another container on the proxy's network, the way the tunnel's container reaches it.
ask() { docker run --rm --network "${project}_default" "$image" curl -sS -o /dev/null -w '%{http_code}' "$@"; }
agent='ke-proxy-log-check/1 (made up)'
# 203.0.113.0/24 is a range kept for documentation (RFC 5737): nobody's address.
from=203.0.113.77
# Several requests from one such container, one after the other (or, with `together` first, all at once), each
# path sent as it is written here: `..` not resolved, nothing encoded or decoded. `HEAD ` or `POST ` before a path
# is its method; `WHOLE ` has the request line carry the whole address, not the path alone. Prints the status of
# each.
ask_each() {
  docker run --rm --network "${project}_default" -e AGENT="$agent" -e FROM="$from" "$image" sh -c '
    together=0; [ "$1" != together ] || { together=1; shift; }
    one() {
      u=$1; how=
      case "$u" in "HEAD "*) how=-I; u=${u#HEAD } ;; "POST "*) how="-X POST"; u=${u#POST } ;; "WHOLE "*) how="-x http://app:8801"; u=${u#WHOLE } ;; esac
      curl -sS -g --path-as-is --max-time 30 $how -o /dev/null -w "%{http_code} " -A "$AGENT" -H "Cf-Connecting-IP: $FROM" "http://app:8801$u"
    }
    for u in "$@"; do if [ "$together" = 1 ]; then one "$u" & else one "$u"; fi; done; wait' sh "$@"
}
# The application: a second Caddy that answers 200 to everything.
application() {
  docker run -d --name "$project-core" --network "${project}_default" --network-alias core-blue "$image" \
    caddy respond --listen :8801 --body made-up --header 'Set-Cookie: made_up=MADEUP-SETCOOKIE-5d1c' > /dev/null
}
times() { local i; for i in $(seq 1 "$2"); do printf '%s ' "$1"; done; }

# The copy the check runs on: readable by the uid the proxy runs as, like deploy/proxy of a checkout.
mkdir -p "$work/deploy/proxy" "$work/tools"
cp "$here/docker-compose.yml" "$work/deploy/docker-compose.yml"
sed -e 's/^\(\t\tlb_try_duration\) 90s$/\1 2s/' -e 's/^\(\t\t\troll_size\) 100MiB$/\1 1MiB/' "$here/proxy/Caddyfile" > "$work/deploy/proxy/Caddyfile"
[ "$(diff "$here/proxy/Caddyfile" "$work/deploy/proxy/Caddyfile" | grep -c '^[<>]')" = 4 ] \
  || { echo "proxy-log-check: lb_try_duration 90s and roll_size 100MiB are not in $here/proxy/Caddyfile, each as one line: the copy would hold a request as long, and roll as late, as the original" >&2; exit 2; }
printf 'to core-blue:8801\n' > "$work/deploy/proxy/upstream"

# Files of other days, made up, as the proxy's user: $1 is now (seconds), $2 the days a file is kept. A rolled-off
# file is named by the moment it was rolled off; the lines in it are the day before that, the first one of them
# written the moment the file before it was rolled off. Prints what it made: kind, number, name.
cat > "$work/tools/seed.sh" << 'EOF'
set -eu
now=$1 keep=$2 day=86400
umask 077
stamp() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%S; }
name() { echo "access-$(date -u -d "@$1" +%Y-%m-%dT%H-%M-%S).000-time.log"; }
line() { printf '{"ts":"%s.000Z","status":200,"peer":"192.0.2.10","cf_connecting_ip":"203.0.113.77","user_agent":"ke-proxy-log-check/1 (made up, another day)","path":"/made-up/another-day"}\n' "$(stamp "$1")"; }
# One file a day, 16 days back: each rolled off a minute less than a whole number of days ago, so that the one on
# the edge of what is kept is kept at the roll that comes: the worse of the two ways the edge can fall.
k=1
while [ "$k" -le 16 ]; do
  t=$((now - k * day + 60)); f=$(name "$t")
  { line $((t - day)); line $((t - day / 2)); line $((t - 1)); } > "/log/$f"; echo "day $k $f"
  k=$((k + 1))
done
# One rolled off a minute more than the days a file is kept ago: the other side of the edge.
t=$((now - keep * day - 60)); f=$(name "$t")
{ line $((t - day)); line $((t - 1)); } > "/log/$f"; echo "over $keep $f"
# One the proxy wrote over four days: three daily rolls in a row did not happen. Its name is young.
t=$((now - keep * day + 67)); f=$(name "$t")
{ line $((t - 4 * day)); line $((t - 3 * day)); line $((t - 2 * day)); line $((t - day)); line $((t - 1)); } > "/log/$f"; echo "span 4 $f"
# And in the file that is being written: a line from before a stop of 20 days.
line $((now - 20 * day)) >> /log/access.log
EOF
# Every line of every file in the log directory, read: name, lines, lines whose time cannot be read, the time of
# the oldest line and of the newest (seconds).
cat > "$work/tools/table.sh" << 'EOF'
cd /log
for f in access*.log; do
  awk -v f="$f" '
    { s = substr($0, 8, 19) }
    substr($0, 1, 7) == "{\"ts\":\"" && s ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]$/ {
      gsub(/[-T:]/, " ", s); t = mktime(s)
      if (n == 0 || t < lo) lo = t
      if (n == 0 || t > hi) hi = t
      n++; next
    }
    { bad++ }
    END { print f, n + 0, bad + 0, lo + 0, hi + 0 }' "$f"
done
EOF
chmod -R a+rX "$work"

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
application
proxy=$(compose ps -q app)
for _ in $(seq 1 30); do
  compose exec -T app wget -q -O /dev/null -T 2 --header 'x-forwarded-proto: https' http://127.0.0.1:8801/v1/meta 2> /dev/null && break
  sleep 1
done

# 1. What a line holds.
check "$(ask -A "$agent" -H "Cf-Connecting-IP: $from" 'http://app:8801/oauth/authorize?client_id=made-up&state=MADEUP-QUERY-STATE-22aa&code_challenge=MADEUP-QUERY-CHALLENGE-91c4')" 200 "sent: a request with a query string"
check "$(ask -A "$agent" -H "Cf-Connecting-IP: $from" -H 'Authorization: Bearer MADEUP-BEARER-TOKEN-7e2b' -H 'Cookie: made_up=MADEUP-COOKIE-33fd' \
  -H 'Referer: https://made-up.example/back?code=MADEUP-REFERER-CODE-6a0e' -H 'X-Made-Up: MADEUP-HEADER-0b9d' 'http://app:8801/v1/items')" 200 "sent: a request with Authorization, Cookie, Referer and a header of its own"
check "$(ask -A "$agent" -H "Cf-Connecting-IP: $from" -X POST -H 'Content-Type: application/x-www-form-urlencoded' \
  --data 'grant_type=authorization_code&code=MADEUP-BODY-CODE-48aa&client_secret=MADEUP-BODY-SECRET-c1d7&code_verifier=MADEUP-BODY-VERIFIER-e5f0' 'http://app:8801/oauth/token')" 200 "sent: POST /oauth/token with a form body"
check "$(ask -A "$agent" 'http://app:8801/v1/meta?probe=MADEUP-QUERY-NOCF-10ab')" 200 "sent: a request without Cf-Connecting-IP, to /v1/meta, from another container"
# What the container's health check and deploy/upgrade.sh ask, from where they ask it.
compose exec -T app wget -q -O /dev/null -T 4 --header 'x-forwarded-proto: https' 'http://127.0.0.1:8801/v1/meta' && ok "sent: the health check's own request, from inside the proxy's container"

# 2. A credential in the path. The three made-up ones: each has a part that is in no other string of this check, in
# whatever case and however its first character is encoded, and that is what is looked for afterwards.
secret=MADEUP-CALENDAR-SECRET-7f3a9c2e1 # 32 characters, as a calendar picture's
code=MADEUP-PAIRING-CODE-4d1e8b
short=QZX-7KM # a pairing code in the shape of a real one; nobody's
number=req_MADEUP-REQUEST-NUMBER-0123456789 # as an authorisation request's: req_ and 32 characters
sent_calendar='calendar-secret|7f3a9c2e1'
sent_pairing='pairing-code|4d1e8b|qzx-7km'
sent_authorisation='request-number|0123456789'
lower() { printf '%s' "$1" | tr 'A-Z' 'a-z'; }
long=$(printf 'x%.0s' $(seq 1 4000))
calendar=(
  "/c/$secret.svg" "/c/$secret.svg?theme=dark&range=year" "HEAD /c/$secret.svg" "POST /c/$secret.svg" "WHOLE /c/$secret.svg"
  "/c/$secret" "/c/$secret.png" "/c/$secret.svg/" "/c/$secret.svg/more" "/c/$secret.svg.svg"
  "/C/$secret.svg" "/c/$(lower "$secret").SVG"
  "//c/$secret.svg" "/c//$secret.svg"
  "/%63/$secret.svg" "/c%2F$secret.svg" "/c/%4D${secret#M}.svg" "/c/%254D${secret#M}.svg" "/c/$secret%2Esvg"
  "/x/../c/$secret.svg" "/x/%2e%2e/c/$secret.svg" "/x/%2E./c/$secret.svg" "/./c/$secret.svg" "/c/./$secret.svg" "/c/x/../$secret.svg" "//../c/$secret.svg"
  "/c\\$secret.svg" "/c%5C$secret.svg"
  "/c/$secret$long.svg"
)
pairing=(
  "/v1/device-codes/$code" "/v1/device-codes/$code/request" "POST /v1/device-codes/$code/approve" "POST /v1/device-codes/$code/deny"
  "/v1/device-codes/$short" "POST /v1/device-codes/$short/approve"
  "/v1/device-codes/$code/" "/v1/device-codes/$code/approve/more"
  "/V1/DEVICE-CODES/$code" "/v1/Device-Codes/$(lower "$code")"
  "//v1//device-codes//$code"
  "/v1/%64evice-codes/$code" "/v1/device-codes%2F$code" "/v1/device-codes/%4D${code#M}" "/v1/device-codes/%254D${code#M}" "/%76%31/device-codes/$short"
  "/v1/x/../device-codes/$code" "/v1/%2e/device-codes/$code/approve" "/x/%2E%2E/v1/device-codes/$code" "//../v1/device-codes/$code"
  "/v1\\device-codes\\$code" "/v1/device-codes%5C$code"
  "/v1/device-codes/$code$long"
)
authorisation=(
  "/v1/oauth/requests/$number" "POST /v1/oauth/requests/$number/decision"
  "/v1/oauth/requests/$number/" "/v1/oauth/requests/$number/decision/more"
  "/V1/OAUTH/REQUESTS/$number" "/v1/oauth/Requests/$(lower "$number")"
  "//v1/oauth//requests/$number"
  "/v1/oauth/%72equests/$number" "/v1/oauth/requests%2F$number" "/v1/oauth/requests/%72eq_${number#req_}" "/v1/oauth/requests/%2572eq_${number#req_}"
  "/v1/oauth/x/../requests/$number" "/v1/%2e%2e/v1/oauth/requests/$number/decision" "/v1/oauth/./requests/$number" "//../v1/oauth/requests/$number"
  "/v1/oauth\\requests\\$number" "/v1/oauth/requests%5C$number"
  "/v1/oauth/requests/$number$long"
)
# With a `\` where Caddy does not take it for a `/`: the word [backslash].
backslash=("/x\\..\\c\\$secret.svg" "/v1/x\\..\\device-codes/$code" "/v1/oauth/x%5C..%5Crequests/$number")
# Paths that begin like those and carry nothing: written as Caddy reads them, which for the first five is as they
# were asked for; the last has its `.` and `..` resolved and its doubled slash taken as one.
plain=("POST /v1/device-codes" "/v1/oauth/requests" "/c" "/calendar/2026-12" "/v1/devices/made-up-device" "/made-up//a/./b/../c/")
# Paths that begin at a credential's place and leave it by `..`: what is asked for is where they lead, and that is
# what is written, without what they went through. Each with what is to be written for it.
leaving=() leads_to=()
leave() { leaving+=("$1"); leads_to+=("$2"); }
leave "/c/$secret.svg/.." /c
leave "/c/$secret.svg/%2e%2e" /c
leave "/c/$secret.svg/../../calendar/2026-12" /calendar/2026-12
leave "/x/../c/$secret.svg/%2E%2E/../calendar/2026-12" /calendar/2026-12
leave "/v1/device-codes/$code/.." /v1/device-codes
leave "POST /v1/device-codes/$code/approve/%2e%2e/%2E%2e" /v1/device-codes
leave "/v1/device-codes/$short/../../devices/made-up-device" /v1/devices/made-up-device
leave "/v1/oauth/requests/$number/.." /v1/oauth/requests
leave "POST /v1/oauth/requests/$number/decision/%2e%2e/.." /v1/oauth/requests
leave "/v1/oauth/requests/$number/../../../items" /v1/items
check "$(ask_each "${calendar[@]}")" "$(times 200 ${#calendar[@]})" "sent: a calendar picture's address with a made-up secret, in ${#calendar[@]} spellings"
check "$(ask_each "${pairing[@]}")" "$(times 200 ${#pairing[@]})" "sent: a made-up pairing code in the path, in ${#pairing[@]} spellings"
check "$(ask_each "${authorisation[@]}")" "$(times 200 ${#authorisation[@]})" "sent: a made-up authorisation request's number in the path, in ${#authorisation[@]} spellings"
check "$(ask_each "${backslash[@]}")" "$(times 200 ${#backslash[@]})" "sent: the three again, each with a \\ that Caddy does not take for a /"
check "$(ask_each "${plain[@]}")" "$(times 200 ${#plain[@]})" "sent: ${#plain[@]} paths that begin like those and carry no credential"
check "$(ask_each "${leaving[@]}")" "$(times 200 ${#leaving[@]})" "sent: ${#leaving[@]} paths that begin at a credential's place, with the made-up credential, and leave it by .."
# A path that names two of Caddy's own placeholders: the words are written, not what they stand for.
named='/made-up/{http.request.header.Authorization}/{http.request.uri.query}'
check "$(ask -g -A "$agent" -H "Cf-Connecting-IP: $from" -H 'Authorization: Bearer MADEUP-BEARER-NAMED-2c7d' "http://app:8801$named?q=MADEUP-QUERY-NAMED-55aa")" 200 "sent: a path that names Caddy's placeholders for the Authorization header and the query string, with both"

# The application goes away: the proxy holds the next request (2 s here), then answers 502 itself.
docker rm -f "$project-core" > /dev/null
check "$(ask --max-time 30 -A "$agent" -H "Cf-Connecting-IP: $from" -H 'X-Made-Up: MADEUP-HEADER-502-9e1a' 'http://app:8801/v1/items?cursor=MADEUP-QUERY-502-3b3b')" 502 "sent: a request the proxy answers 502 itself, the application being gone"
check "$(ask_each together "/c/$secret.svg" "/v1/device-codes/$code/approve" "/v1/oauth/requests/$number/decision")" "502 502 502 " "sent: one of each kind with a credential, answered 502 by the proxy itself"
sleep 1

log=$(in_log_dir 'cat /log/access.log')
peer=$(docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' "${project}_default")
# A line is these six in this order and nothing else; an address is digits, dots, colons and a-f.
shape='^\{"ts":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z","status":[0-9]{3},"peer":"[0-9a-f.:]+","cf_connecting_ip":"[0-9a-f.:,]*","user_agent":"([^"\\]|\\.)*","path":"([^"\\]|\\.)*"\}$'
before=$((4 + ${#calendar[@]} + ${#pairing[@]} + ${#authorisation[@]} + ${#backslash[@]} + ${#plain[@]}))
with=$((before - 4 + ${#leaving[@]} + 1))
check "$(printf '%s\n' "$log" | grep -c .)" $((4 + with + 4)) "the log has one line for each of those requests, and none for the health check's"
check "$(printf '%s\n' "$log" | grep -c -v -E "$shape" || true)" 0 "every line is ts, status, peer, cf_connecting_ip, user_agent, path: nothing else"
line() { printf '%s\n' "$log" | sed -n "${1}p" | sed -E 's/^\{"ts":"[^"]*",//; s/"peer":"[^"]*",//'; }
check "$(line 1)" "\"status\":200,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"/oauth/authorize\"}" "the request with a query string: the path, no query; the origin is Cf-Connecting-IP's value"
check "$(line 2)" "\"status\":200,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"/v1/items\"}" "the request with Authorization and Cookie: the path, no header but the two"
check "$(line 3)" "\"status\":200,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"/oauth/token\"}" "POST /oauth/token: the path, nothing of the body"
check "$(line 4)" "\"status\":200,\"cf_connecting_ip\":\"\",\"user_agent\":\"$agent\",\"path\":\"/v1/meta\"}" "without Cf-Connecting-IP: the field is empty, and /v1/meta from elsewhere is written"
check "$(line $((4 + with + 1)))" "\"status\":502,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"/v1/items\"}" "the proxy's own 502: the same six, no query"
# (One more when the container's health check, every 30 s, fell into the seconds without an application: answered
# 502 too, not in the log, and its line in the output says nothing of a request either.)
errors=$(docker logs "$proxy" 2>&1 | grep -c '"status":502' || true)
if [ "$errors" = 4 ] || [ "$errors" = 5 ]; then ok "the container's own output has its line about each of the four 502"; else no "the container's own output has its line about each of the four 502 (is: $errors; should be: 4, or 5 with the health check's)"; fi
check "$(printf '%s\n' "$log" | grep -c -E '"peer":"(127\.0\.0\.1|::1)"' || true)" 0 "no line is from the container's own 127.0.0.1"
# A path with a credential: the fixed word, in every spelling and also when the proxy answered 502 itself.
paths() { printf '%s\n' "$log" | grep -c -F "\"path\":\"$1\"}" || true; }
check "$(paths '/c/[cred]')" $((${#calendar[@]} + 1)) "a calendar picture's address is written /c/[cred], in every spelling"
check "$(paths '/v1/device-codes/[cred]')" $((${#pairing[@]} + 1)) "a path with a pairing code is written /v1/device-codes/[cred], in every spelling"
check "$(paths '/v1/oauth/requests/[cred]')" $((${#authorisation[@]} + 1)) "a path with an authorisation request's number is written /v1/oauth/requests/[cred], in every spelling"
check "$(paths '[backslash]')" ${#backslash[@]} "a path with a \\ that Caddy does not take for a / is written [backslash]"
check "$(printf '%s\n' "$log" | sed -n "$((before + 1)),$((before + ${#leaving[@]}))p" | sed -E 's/.*"path":"(.*)"\}$/\1/' | tr '\n' ' ')" "$(printf '%s ' "${leads_to[@]}")" \
  "a path that leaves a credential's place by .. is written as where it leads, without what it went through"
check "$(line $((4 + with)))" "\"status\":200,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"$named\"}" "a path that names Caddy's placeholders is written as those words, not as what they stand for"
check "$(printf '%s\n' "$log" | sed -E 's/.*"path":"(.*)"\}$/\1/' | LC_ALL=C sort -u | tr '\n' ' ')" \
  "/c /c/[cred] /calendar/2026-12 /made-up/a/c/ $named /oauth/authorize /oauth/token /v1/device-codes /v1/device-codes/[cred] /v1/devices/made-up-device /v1/items /v1/meta /v1/oauth/requests /v1/oauth/requests/[cred] [backslash] " \
  "those are the only paths written: one that carries no credential is written as Caddy reads it, . and .. resolved"

# 3. How long a line is kept. The application is back; files of other days are put beside the log, and 1 MiB of
# requests is written, which rolls it (1 MiB in the copy): at a roll the files that are too old are deleted.
application
began=$(date +%s)
docker run --rm --network none --user 10001:10001 -v "$volume:/log" -v "$work/tools:/tools:ro" "$image" sh /tools/seed.sh "$began" "$keep" > "$work/seeded"
check "$(docker run --rm --network "${project}_default" "$image" curl -sS -o /dev/null -w '%{http_code}\n' -A "$agent" "http://app:8801/made-up/to-roll/[1-300]/$long" | grep -c '^200$' || true)" 300 "sent: 300 requests of 4 kB each, 1 MiB and more: the log is rolled"
over=$(sed -n 's/^over [0-9]* //p' "$work/seeded")
# The roll is made as the line that fills the file is written; the deleting follows it at once, on its own.
for _ in $(seq 1 20); do
  listing=$(in_log_dir 'ls /log')
  if printf '%s\n' "$listing" | grep -q -e '-size\.log$' && ! printf '%s\n' "$listing" | grep -q -x -F "$over"; then break; fi
  sleep 0.5
done
sleep 1
in_log_dir 'sh /tools/table.sh' > "$work/table"
now=$(date +%s)
# Of the files of other days: which are left (by their number of days), and the age of the oldest line in them.
left=$(awk 'NR == FNR { has[$1] = 1; next } $1 == "day" && ($3 in has) { printf "%s ", $2 }' "$work/table" "$work/seeded")
oldest=$(awk -v now="$now" 'NR == FNR { lo[$1] = $4; next } $1 == "day" && ($3 in lo) && now - lo[$3] > age { age = now - lo[$3] } END { print age + 0 }' "$work/table" "$work/seeded")
rolled=$(awk '$1 ~ /-size\.log$/ { n++; name = $1 } END { print (n == 1 ? name : "") }' "$work/table")
age_in() { awk -v f="$1" -v now="$now" '$1 == f { print now - $4; found = 1 } END { if (!found) print -1 }' "$work/table"; }
span=$(sed -n 's/^span [0-9]* //p' "$work/seeded")
check "$(awk '{ bad += $3 } END { print bad + 0 }' "$work/table")" 0 "after the roll every line of every file in the log directory was read, and each has its time"
check "$left$(awk -v f="$over" '$1 == f { print "and the one a minute over" }' "$work/table")" "$(seq 1 "$keep" | tr '\n' ' ')" \
  "deleted at the roll: every file rolled off more than $keep days ago, by the time in its name; the one a minute short of $keep days is kept"
if [ "$oldest" -gt 0 ] && [ "$oldest" -lt $((13 * day)) ]; then
  ok "the lines left in the files of one day each were read: none is older than 13 x 24 h, so none passes 14 x 24 h before the next daily roll"
else
  no "the lines left in the files of one day each were read: none is older than 13 x 24 h, so none passes 14 x 24 h before the next daily roll (the oldest is $((oldest / 3600)) h old; should be: less than $((13 * 24)))"
fi
if [ $((keep + 2)) -lt 14 ]; then
  ok "a file can be kept until its name is $keep days old and a day more, and its first line is a day older than its name: $keep + 2 days is less than 14"
else
  no "a file can be kept until its name is $keep days old and a day more, and its first line is a day older than its name: $keep + 2 days is not less than 14"
fi
check "$(in_log_dir 'stat -c "%a %u:%g" /log/*-size.log' | tr '\n' ' ')" "600 10001:10001 " "the file rolled off in this run is 0600 and the proxy's user's, like the log"
# What the proxy does not keep to (deploy/README.md says so, with what to do): shown, so that it stays known.
if [ "$(age_in "$span")" -gt $((14 * day)) ]; then
  known "not kept to: a file that holds four days (three daily rolls in a row did not happen) is kept by its name: a line older than 14 x 24 h is still there"
else
  no "a file that holds four days and whose name is young was to be still there, with a line older than 14 x 24 h: deploy/README.md says so (the age of its oldest line is: $(age_in "$span") s)"
fi
if [ -n "$rolled" ] && [ "$(age_in "$rolled")" -gt $((14 * day)) ]; then
  known "not kept to: a line that was in access.log from before a stop of 20 days is rolled off under today's name and kept: no deletion reads the lines of a file"
else
  no "the line put in access.log with a time of 20 days ago was to be in the one file rolled off in this run: deploy/README.md says so (that file is: ${rolled:-not there, or more than one})"
fi

# 4. Nothing that was sent is anywhere: the log, the files rolled off it (the lines of 1 and 2 are in one now), the
# container's own output.
hits() { echo "$(in_log_dir "grep -c -F '\"path\":\"$1\"}' /log/$rolled || true") of them in the file rolled off; what was sent: $(in_log_dir "grep -c -i -E '$2' /log/access.log || true") $(in_log_dir "cat /log/access-*.log | grep -c -i -E '$2' || true") $(docker logs "$proxy" 2>&1 | grep -c -i -E "$2" || true)"; }
check "$(hits '/c/[cred]' "$sent_calendar")" "$((${#calendar[@]} + 1)) of them in the file rolled off; what was sent: 0 0 0" "the made-up calendar secret: in the log, in the files rolled off, in the container's output, 0 times; /c/[cred] is there"
check "$(hits '/v1/device-codes/[cred]' "$sent_pairing")" "$((${#pairing[@]} + 1)) of them in the file rolled off; what was sent: 0 0 0" "the made-up pairing codes: in the log, in the files rolled off, in the container's output, 0 times; /v1/device-codes/[cred] is there"
check "$(hits '/v1/oauth/requests/[cred]' "$sent_authorisation")" "$((${#authorisation[@]} + 1)) of them in the file rolled off; what was sent: 0 0 0" "the made-up authorisation request's number: in the log, in the files rolled off, in the container's output, 0 times; /v1/oauth/requests/[cred] is there"
check "$(in_log_dir 'cat /log/* | grep -c -i MADEUP || true')" 0 "none of the made-up strings is anywhere in the log directory"
check "$(docker logs "$proxy" 2>&1 | grep -c -i MADEUP || true)" 0 "none of them is in the container's own output (docker's log of it)"
check "$(docker logs "$proxy" 2>&1 | grep -c -E '"(path|user_agent|cf_connecting_ip)":' || true)" 0 "no line of the access log is in the container's own output"
check "$(in_log_dir 'stat -c "%a %u:%g" /log /log/access.log' | tr '\n' ' ')" "700 10001:10001 600 10001:10001 " "the directory is 0700 and the file 0600, both the proxy's user's"
if [ "$show" = 1 ]; then
  echo "the lines (made-up requests; the network of this run is $peer):"
  printf '%s\n' "$log"
  echo "the files after the roll (made up, but for access.log and the one rolled off in this run): lines, and the age of the oldest line in days"
  awk -v now="$now" '{ printf "  %-44s %4d  %6.2f\n", $1, $2, (now - $4) / 86400 }' "$work/table"
fi

if [ "$failed" = 0 ]; then echo "proxy-log-check: all hold, on $image"; else echo "proxy-log-check: NOT all hold, on $image" >&2; fi
exit "$failed"
