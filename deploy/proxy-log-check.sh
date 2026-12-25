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
#   - what is written as the path: made-up credentials, for each kind of address the Caddyfile names, each in every
#     spelling (case, slashes, percent-encoding, `..`, `\`, no ending, more after it, very long), and in the
#     spellings that the proxy and the application read differently (an encoded slash or an empty segment that
#     `..` steps back out of). The line has a fixed word, a path that is not plain is written as [not-plain], and
#     what was sent is in none of: the log, the files rolled off it, the container's output;
#   - how long a line is kept: made-up files of other days whose lines carry their own times, a roll, and then
#     every line that is left is read. What the proxy deletes by itself, and what it leaves (a file that holds
#     more than a day, lines from before a stop); then deploy/proxy-log-clean.sh is run as the host's timer runs
#     it, while the proxy writes, in both ways the proxy can hold its file, with the proxy stopped, and with the
#     access log switched off: after each, no line in the directory is older than 13 x 24 h, no line that was
#     written meanwhile is missing, and there is no NUL byte in the log.
# Three things of the Caddyfile are others in the copy it runs on: the proxy holds a request for an application it
# cannot reach for 2 s, not 90 s, so that the requests it answers 502 itself do not take minutes; the log is
# rolled at 1 MiB, not 100 MiB, so that a roll can be had by writing 1 MiB; and the minute of the day at which the
# log is rolled is not 00:00 UTC but the one 12 hours after this run began, so that the proxy does not put a new
# access.log in the place of the one that is being checked in the middle of a run (a run across 00:00 UTC failed
# for that, core#240). The roll at that minute is not checked here. How long a file is kept is as it is.
# To be run again whenever the proxy's image, its `log` block or the cleaning script changes. It takes from half
# a minute to more than three, by the machine (deploy/README.md has the times that were measured, and where).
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
  docker rm -f "$project-core" "$project-load" > /dev/null 2>&1 || true
  compose down --remove-orphans > /dev/null 2>&1 || true
  docker volume rm "$volume" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap clean EXIT
ok() { printf 'ok    %s\n' "$1"; }
no() { printf 'FAIL  %s\n' "$1"; failed=1; }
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
# The minute of the day the copy rolls at: 12 hours from now, so that no run comes near it. It is counted from the
# seconds since 1970, whose days are UTC days of 86400 s (the container's clock is UTC), with no option of `date`
# that only one kind of it has. When that minute is the Caddyfile's own, it is the minute after it.
at=$(( ($(date +%s) / 60 + 720) % 1440 ))
[ "$(printf '%02d:%02d' $((at / 60)) $((at % 60)))" != "$(sed -n 's/^\t\t\troll_at \([0-9][0-9]:[0-9][0-9]\)$/\1/p' "$here/proxy/Caddyfile")" ] || at=$(( (at + 1) % 1440 ))
sed 's/^\(\t\t\troll_at\) [0-9][0-9]:[0-9][0-9]$/\1 '"$(printf '%02d:%02d' $((at / 60)) $((at % 60)))"'/' "$work/deploy/proxy/Caddyfile" > "$work/Caddyfile"
cat "$work/Caddyfile" > "$work/deploy/proxy/Caddyfile"
[ "$(diff "$here/proxy/Caddyfile" "$work/deploy/proxy/Caddyfile" | grep -c '^[<>]')" = 6 ] \
  || { echo "proxy-log-check: lb_try_duration 90s, roll_size 100MiB and roll_at with a minute of the day (00:00) are not in $here/proxy/Caddyfile, each as one line: the copy would hold a request as long, roll as late, or roll at the same minute of the day, as the original" >&2; exit 2; }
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
# One the proxy wrote over three days: two daily rolls in a row did not happen. Its name is an hour short of the
# days a file is kept; its 12 lines are six hours apart, the youngest 11 days and 3 hours old, the oldest 13 days
# and 21 hours: 4 of them are older than 13 x 24 h, each by 3 hours and more.
t=$((now - keep * day + 3600)); f=$(name "$t")
j=11; while [ "$j" -ge 0 ]; do line $((now - 11 * day - 3 * 3600 - j * 6 * 3600)); j=$((j - 1)); done > "/log/$f"; echo "missed 2 $f"
# And in the file that is being written: a line from before a stop of 20 days.
line $((now - 20 * day)) >> /log/access.log
EOF
# Every line of every file in the log directory, read: name, lines with a time, lines whose time cannot be read,
# the time of the oldest line and of the newest (seconds), lines older than $1 (seconds), blank lines. A blank line
# (spaces only) is not a line: the cleaning leaves one where a line of access.log was. Spaces before a line are
# not part of it: the cleaning leaves them where a last line was that had not been ended.
cat > "$work/tools/table.sh" << 'EOF'
cd /log
for f in access*.log; do
  awk -v f="$f" -v cut="$1" '
    /^ *$/ { blank++; next }
    { sub(/^ +/, ""); s = substr($0, 8, 19) }
    substr($0, 1, 7) == "{\"ts\":\"" && s ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]$/ {
      gsub(/[-T:]/, " ", s); t = mktime(s)
      if (n == 0 || t < lo) lo = t
      if (n == 0 || t > hi) hi = t
      if (t < cut) over++
      n++; next
    }
    { bad++ }
    END { print f, n + 0, bad + 0, lo + 0, hi + 0, over + 0, blank + 0 }' "$f"
done
EOF
# In access.log, the first $1 lines that carry a time of this century get the time $2 in its place: the same 19
# characters' room, nothing moves. This is how a line of the file that is being written is made old here.
cat > "$work/tools/setback.sh" << 'EOF'
set -eu
f=/log/access.log
awk -v n="$1" '{ if (k < n && substr($0, 1, 8) == "{\"ts\":\"2") { print at + 7; k++ } at += length($0) + 1 }' "$f" > /tmp/where
while read -r where; do printf '%s' "$2" | dd of="$f" bs=1 seek="$where" conv=notrunc 2> /dev/null; done < /tmp/where
wc -l < /tmp/where
EOF
# Of the requests tagged $1: how many lines there are, how many different numbers they carry; and the NUL bytes
# in all the files.
cat > "$work/tools/load.sh" << 'EOF'
cd /log
echo "$(cat access*.log | grep -c "load $1 " || true) $(cat access*.log | sed -n "s/.*load $1 \([0-9]*\)).*/\1/p" | sort -u | wc -l) $(cat access*.log | tr -cd '\000' | wc -c)"
EOF
# How the proxy holds access.log, read in its container from the process that has the file open: with O_APPEND
# or without.
cat > "$work/tools/flags.sh" << 'EOF'
for l in /proc/[0-9]*/fd/*; do
  case "$(readlink "$l" 2> /dev/null)" in
    */access.log)
      flags=$(sed -n 's/^flags:[[:space:]]*//p' "${l%/fd/*}/fdinfo/${l##*/}")
      if [ $((0$flags & 02000)) -ne 0 ]; then echo "O_APPEND"; else echo "no O_APPEND"; fi
      ;;
  esac
done
EOF
cp "$here/proxy-log-clean.sh" "$work/tools/proxy-log-clean.sh"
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
# Paths that begin like those and carry nothing, and one with a made-up secret somewhere else: all plain, written
# as they were sent. (The last is the one way a credential can reach the log: put where the application does not
# take it for one. The application answers 404 to that address.)
elsewhere=PLACED-ELSEWHERE-5b2d9e04c7
plain=("POST /v1/device-codes" "/v1/oauth/requests" "/c" "/calendar/2026-12" "/v1/devices/made-up-device" "/x/$elsewhere.svg")
# Paths that are not plain, each with what is to be written for it: a fixed word, whatever was in the path.
odd=() odd_written=()
put() { odd+=("$1"); odd_written+=("$2"); }
wrote() { local n=0 w; for w in "${odd_written[@]}"; do [ "$w" != "$1" ] || n=$((n + 1)); done; echo "$n"; }
# With a `\` where Caddy does not take it for a `/`, and one that carries no credential.
put "/x\\..\\c\\$secret.svg" '[not-plain]'
put "/v1/x\\..\\device-codes/$code" '[not-plain]'
put "/v1/oauth/x%5C..%5Crequests/$number" '[not-plain]'
put "/made-up//a/./b/../c/" '[not-plain]'
# Paths that begin at a credential's place and leave it by `..`.
put "/c/$secret.svg/.." '[not-plain]'
put "/c/$secret.svg/%2e%2e" '[not-plain]'
put "/c/$secret.svg/../../calendar/2026-12" '[not-plain]'
put "/x/../c/$secret.svg/%2E%2E/../calendar/2026-12" '[not-plain]'
put "/v1/device-codes/$code/.." '[not-plain]'
put "POST /v1/device-codes/$code/approve/%2e%2e/%2E%2e" '[not-plain]'
put "/v1/device-codes/$short/../../devices/made-up-device" '[not-plain]'
put "/v1/oauth/requests/$number/.." '[not-plain]'
put "POST /v1/oauth/requests/$number/decision/%2e%2e/.." '[not-plain]'
put "/v1/oauth/requests/$number/../../../items" '[not-plain]'
# The two readings differ. A segment with an encoded slash in it, and `..` to step back out of it: to Caddy, which
# decodes first, two segments, of which `..` takes one (/a/c/…); to the application, which does not decode a
# slash, one segment, gone with the `..` (/c/…): the application answers these as the credential's own address.
put "/a%2Fb/../c/$secret.svg" '[not-plain]'
put "/a%2fb/%2e%2e/c/$secret.svg" '[not-plain]'
put "/a%2Fb%2Fc/../../c/$secret.svg" '[not-plain]'
put "/a%2Fb%2Fc%2Fd/../c/$secret.svg" '[not-plain]'
put "WHOLE /a%2Fb/../c/$secret.svg" '[not-plain]'
put "/a%2Fb/../v1/device-codes/$code" '[not-plain]'
put "/v1/a%2Fb/../device-codes/$code" '[not-plain]'
put "/a%2Fb/../v1/device-codes/$code/request" '[not-plain]'
put "/a%2Fb/../v1/oauth/requests/$number" '[not-plain]'
# The same with no `%` at all: an empty segment is a segment to the application, and `..` takes it; Caddy takes
# the two slashes for one, and `..` takes the segment before.
put "/c//../$secret.svg" '[not-plain]'
put "/v1/device-codes//../$code" '[not-plain]'
put "/v1//../device-codes/$code" '[not-plain]'
put "/v1/oauth/requests//../$number" '[not-plain]'
put "/v1/oauth//../requests/$number" '[not-plain]'
# A sample of 6000 generated ones (segments, dots, slashes and backslashes, plain and encoded, put into and around
# the three addresses): 24 that the application reads as beginning at a credential's place and that no rule of
# Caddy's reading takes, …
put "/%2E/%2e/c/%2e/$secret.svg%2F.." '[not-plain]'
put "/a%2Fb%2Fc/../c/$secret.svg" '[not-plain]'
put "/a%2Fb%2Fc/../../a%2Fb%2Fc/../../c/$secret.svg" '[not-plain]'
put "/c/$secret.svg/../x/.." '[not-plain]'
put "/a%2fb/.%2e/./c/%2e/$secret.svg" '[not-plain]'
put "/a%2Fb/y/../%2e%2e/c/$secret.svg/" '[not-plain]'
put "/a%2Fb%2Fc/.%2E/../c/$secret.svg" '[not-plain]'
put "/x/a%2fb/../../v1/device-codes/$code" '[not-plain]'
put "/v1/a%2Fb/y/../.%2e/device-codes/$code" '[not-plain]'
put "/a%2Fb/y/../%2E./v1/device-codes/$code/%2e%2e" '[not-plain]'
put "/a%2fb/../a%2Fb%2Fc/../../../v1/a%5Cb/%2E./%64evice-codes/$code" '[not-plain]'
put "/a%2fb/../../v1//.%2e/device-codes/$code" '[not-plain]'
put "/v1/a%2fb/.%2e/device-codes/$code/" '[not-plain]'
put "/v1//%2e%2e/device-codes/$code" '[not-plain]'
put "/%2E/a%2Fb%2Fc/../../v1/%2E/device-codes/$code" '[not-plain]'
put "/v1/oauth/%2E/requests//%2e%2e/$number" '[not-plain]'
put "/v1/oauth/a%2Fb/a%2Fb/y/../%2E./y/../../requests/$number" '[not-plain]'
put "/a%2Fb%2Fc/a%2fb/../../../v1/oauth/requests/$number" '[not-plain]'
put "/v1/oauth/a%2Fb/../requests/$number" '[not-plain]'
put "/a%2Fb%2Fc/../../v1/oauth/%2e/requests/$number" '[not-plain]'
put "/a%2Fb%2Fc/../../v1/oauth/requests/$number" '[not-plain]'
put "/a%2fb/../../a%2Fb%2Fc/../../v1/oauth/requests/a%252Fb/../$number" '[not-plain]'
put "/a%2fb/.%2e/a%2fb/../../v1/oauth/requests/$number" '[not-plain]'
put "/x/a%2Fb%2Fc/../../c/$secret.svg" '[not-plain]'
# … four that Caddy's reading takes for a credential's place, and six that neither reading does.
put "/v1/device-code%73/a;b\\../$code" '/v1/device-codes/[cred]'
put "/c/./a%2Fb%2Fc/../../%2e/$secret.svg" '/c/[cred]'
put "/c/a%2fb/../../$secret.svg" '/c/[cred]'
put "/x//.%2e/c/$secret.svg" '/c/[cred]'
put "/X-1/a%5Cb/.%2e/c/$secret.svg" '[not-plain]'
put "/v1/a%5Cb/%2e%2e/device-cod%2565s/$code/..;/" '[not-plain]'
put "/~u%5Cv1/oauth/a%2Fb%2Fc/../.%2e/requests/$number" '[not-plain]'
put "/X-1//c/$secret.svg" '[not-plain]'
put "/v1/oauth/req%2555ests/$number" '[not-plain]'
put "/X-1/c/%2e%2F%2e/$secret.svg" '[not-plain]'
check "$(ask_each "${calendar[@]}")" "$(times 200 ${#calendar[@]})" "sent: a calendar picture's address with a made-up secret, in ${#calendar[@]} spellings"
check "$(ask_each "${pairing[@]}")" "$(times 200 ${#pairing[@]})" "sent: a made-up pairing code in the path, in ${#pairing[@]} spellings"
check "$(ask_each "${authorisation[@]}")" "$(times 200 ${#authorisation[@]})" "sent: a made-up authorisation request's number in the path, in ${#authorisation[@]} spellings"
check "$(ask_each "${plain[@]}")" "$(times 200 ${#plain[@]})" "sent: ${#plain[@]} plain paths: five that begin like those and carry no credential, one with a made-up secret somewhere else"
check "$(ask_each "${odd[@]}")" "$(times 200 ${#odd[@]})" "sent: ${#odd[@]} paths that are not plain, with the made-up credentials: a \\ that Caddy does not take for a /, leaving a credential's place by .., and those the proxy and the application read differently"
# Two paths that name Caddy's own placeholders: not plain, and the words are not put in place of what they stand
# for before the path is looked at (the second would be plain if they were).
named='/made-up/{http.request.header.Authorization}/{http.request.uri.query}'
named_plain='/made-up/{http.request.header.X-Made-Up}'
check "$(ask -g -A "$agent" -H "Cf-Connecting-IP: $from" -H 'Authorization: Bearer MADEUP-BEARER-NAMED-2c7d' "http://app:8801$named?q=MADEUP-QUERY-NAMED-55aa")" 200 "sent: a path that names Caddy's placeholders for the Authorization header and the query string, with both"
check "$(ask -g -A "$agent" -H "Cf-Connecting-IP: $from" -H 'X-Made-Up: MADEUP-HEADER-NAMED-77c1' "http://app:8801$named_plain")" 200 "sent: a path that names Caddy's placeholder for a header whose value would be a plain segment"

# The application goes away: the proxy holds the next request (2 s here), then answers 502 itself.
docker rm -f "$project-core" > /dev/null
check "$(ask --max-time 30 -A "$agent" -H "Cf-Connecting-IP: $from" -H 'X-Made-Up: MADEUP-HEADER-502-9e1a' 'http://app:8801/v1/items?cursor=MADEUP-QUERY-502-3b3b')" 502 "sent: a request the proxy answers 502 itself, the application being gone"
check "$(ask_each together "/c/$secret.svg" "/v1/device-codes/$code/approve" "/v1/oauth/requests/$number/decision" "/a%2Fb/../c/$secret.svg")" "502 502 502 502 " "sent: one of each kind with a credential, and one that the application would read as a calendar picture's, answered 502 by the proxy itself"
sleep 1

log=$(in_log_dir 'cat /log/access.log')
peer=$(docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' "${project}_default")
# A line is these six in this order and nothing else; an address is digits, dots, colons and a-f.
shape='^\{"ts":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z","status":[0-9]{3},"peer":"[0-9a-f.:]+","cf_connecting_ip":"[0-9a-f.:,]*","user_agent":"([^"\\]|\\.)*","path":"([^"\\]|\\.)*"\}$'
before=$((4 + ${#calendar[@]} + ${#pairing[@]} + ${#authorisation[@]} + ${#plain[@]}))
with=$((before - 4 + ${#odd[@]} + 2))
check "$(printf '%s\n' "$log" | grep -c .)" $((4 + with + 5)) "the log has one line for each of those requests, and none for the health check's"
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
if [ "$errors" = 5 ] || [ "$errors" = 6 ]; then ok "the container's own output has its line about each of the five 502"; else no "the container's own output has its line about each of the five 502 (is: $errors; should be: 5, or 6 with the health check's)"; fi
check "$(printf '%s\n' "$log" | grep -c -E '"peer":"(127\.0\.0\.1|::1)"' || true)" 0 "no line is from the container's own 127.0.0.1"
# A path with a credential: the fixed word, in every spelling and also when the proxy answered 502 itself.
paths() { printf '%s\n' "$log" | grep -c -F "\"path\":\"$1\"}" || true; }
check "$(paths '/c/[cred]')" $((${#calendar[@]} + $(wrote '/c/[cred]') + 1)) "a calendar picture's address is written /c/[cred], in every spelling"
check "$(paths '/v1/device-codes/[cred]')" $((${#pairing[@]} + $(wrote '/v1/device-codes/[cred]') + 1)) "a path with a pairing code is written /v1/device-codes/[cred], in every spelling"
check "$(paths '/v1/oauth/requests/[cred]')" $((${#authorisation[@]} + $(wrote '/v1/oauth/requests/[cred]') + 1)) "a path with an authorisation request's number is written /v1/oauth/requests/[cred], in every spelling"
check "$(printf '%s\n' "$log" | sed -n "$((before + 1)),$((before + ${#odd[@]}))p" | sed -E 's/.*"path":"(.*)"\}$/\1/' | tr '\n' ' ')" "$(printf '%s ' "${odd_written[@]}")" \
  "a path that is not plain is written as a fixed word, each of the ${#odd[@]} as it should be: [not-plain], $(wrote '[not-plain]') times, also where the application reads a credential's address and Caddy does not"
check "$(line $((4 + with - 1)))|$(line $((4 + with)))" "\"status\":200,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"[not-plain]\"}|\"status\":200,\"cf_connecting_ip\":\"$from\",\"user_agent\":\"$agent\",\"path\":\"[not-plain]\"}" "a path that names Caddy's placeholders is not plain: neither the words nor what they stand for are written"
check "$(paths '[not-plain]') $(printf '%s\n' "$log" | grep -c -E '"status":502,.*"path":"\[not-plain\]"\}$' || true)" "$(($(wrote '[not-plain]') + 3)) 1" "[not-plain] is written for those, for the two that name placeholders, and for the one the application would read as a calendar picture's that the proxy answered 502"
check "$(printf '%s\n' "$log" | sed -E 's/.*"path":"(.*)"\}$/\1/' | LC_ALL=C sort -u | tr '\n' ' ')" \
  "/c /c/[cred] /calendar/2026-12 /oauth/authorize /oauth/token /v1/device-codes /v1/device-codes/[cred] /v1/devices/made-up-device /v1/items /v1/meta /v1/oauth/requests /v1/oauth/requests/[cred] /x/$elsewhere.svg [not-plain] " \
  "those are the only paths written: the four fixed words, and plain paths as they were sent (one of them with a made-up secret put where the application takes it for none)"

# 3. How long a line is kept. The application is back; files of other days are put beside the log, and 1 MiB of
# requests is written, which rolls it (1 MiB in the copy): at a roll the files that are too old are deleted.
application
# Started again, it is not there at once: the proxy has to find it under its name and reach it, and in the copy it
# holds a request 2 s only. So it is asked for through the proxy first, as after the first start (from inside the
# proxy's container: a request that leaves no line), until the answer is 200; only then is anything sent.
for _ in $(seq 1 30); do
  compose exec -T app wget -q -O /dev/null -T 2 --header 'x-forwarded-proto: https' http://127.0.0.1:8801/v1/meta 2> /dev/null && break
  sleep 1
done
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
in_log_dir "sh /tools/table.sh $(($(date +%s) - 13 * day))" > "$work/table"
now=$(date +%s)
# Of the files of other days: which are left (by their number of days), and the age of the oldest line in them.
left=$(awk 'NR == FNR { has[$1] = 1; next } $1 == "day" && ($3 in has) { printf "%s ", $2 }' "$work/table" "$work/seeded")
oldest=$(awk -v now="$now" 'NR == FNR { lo[$1] = $4; next } $1 == "day" && ($3 in lo) && now - lo[$3] > age { age = now - lo[$3] } END { print age + 0 }' "$work/table" "$work/seeded")
rolled=$(awk '$1 ~ /-size\.log$/ { n++; name = $1 } END { print (n == 1 ? name : "") }' "$work/table")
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

# What the proxy leaves by itself: it deletes files by the time in their names and reads no line. Two of the three
# cases in which a line would pass 14 x 24 h, as they stand before the cleaning.
table() { in_log_dir "sh /tools/table.sh $(($(date +%s) - 13 * day))" > "$work/table"; now=$(date +%s); }
of() { awk -v f="$1" -v c="$2" '$1 == f { print $c; found = 1 } END { if (!found) print "not there" }' "$work/table"; }
too_old() { awk '{ n += $6 } END { print n + 0 }' "$work/table"; }
nul() { in_log_dir 'cat /log/access*.log | tr -cd "\000" | wc -c'; }
missed=$(sed -n 's/^missed [0-9]* //p' "$work/seeded")
check "$(of "$missed" 2) $(of "$missed" 6)" "12 4" "two daily rolls missed: the proxy keeps the file that holds three days by its name; of its 12 lines 4 are older than 13 x 24 h"
check "${rolled:+$(of "$rolled" 6)}" 1 "a line that was in access.log from before a stop of 20 days is rolled off under today's name and kept: 1 line older than 13 x 24 h"
check "$(too_old)" 5 "so before the cleaning 5 lines in the directory are older than 13 x 24 h, and nothing of the proxy's would take them out before 14 x 24 h"

# The cleaning, as the host's timer runs it (deploy/proxy-log-clean.sh, as the log's user, on that one directory).
# What it says, without the directory's name.
cleaning() { docker run --rm --network none --user 10001:10001 -v "$volume:/srv/proxy-logs" -v "$work/tools:/tools:ro" "$image" sh /tools/proxy-log-clean.sh /srv/proxy-logs 2>&1 | sed 's/^proxy-log-clean: [^:]*: //' || true; }
did() { printf '%s\n' "$1" | sed -n 's/^lines older than 312 h: this run has removed \([0-9]*\) from [0-9]* rolled-off files (\(.*\)) and blanked \([0-9]*\) in access.log; not blanked: \(.*\); [0-9]* lines kept.*/removed \1 (\2), blanked \3; \4/p'; }
flags() { docker exec --privileged -u 0 "$proxy" sh -c "$(cat "$work/tools/flags.sh")"; }
set_back() { docker run --rm --network none --user 10001:10001 -v "$volume:/log" -v "$work/tools:/tools:ro" "$image" sh /tools/setback.sh "$1" "$(date -u -r $(($(date +%s) - 20 * day)) +%Y-%m-%dT%H:%M:%S 2> /dev/null || date -u -d "@$(($(date +%s) - 20 * day))" +%Y-%m-%dT%H:%M:%S)"; }
# $2 requests one after the other, tagged $1, while the cleaning runs three times; then what the first run said.
under_load() {
  docker run -d --name "$project-load" --network "${project}_default" "$image" sh -c 'i=0; while [ $i -lt '"$2"' ]; do curl -sS -o /dev/null -A "ke-proxy-log-check/1 (made up, load '"$1"' $i)" "http://app:8801/made-up/load/'"$1"'/$i"; i=$((i + 1)); done' > /dev/null
  said=$(cleaning)
  cleaning > /dev/null
  cleaning > /dev/null
  docker wait "$project-load" > /dev/null
  docker rm "$project-load" > /dev/null
}
# 3a. The proxy is running and holds a file it made itself at the roll: without O_APPEND. 40 of the lines it has
# written there are made 20 days old, where they stand. Cleaned while 600 requests are being written.
check "$(flags)" "no O_APPEND" "the proxy holds the access.log it made at the roll without O_APPEND: a file shortened or added to from outside would be damaged by its next line"
check "$(set_back 40)" 40 "in that access.log, 40 lines the proxy wrote are given a time of 20 days ago, where they stand"
under_load R 600
table
check "$(did "$said")" "removed 5 (0 deleted whole, 2 written anew), blanked 40; 0 that were not as read" "cleaned while the proxy was writing: 5 lines taken out of two rolled-off files, 40 lines of access.log written over with spaces"
check "$(too_old) $(of "$missed" 2) ${rolled:+$(of "$rolled" 6)} $(of access.log 7)" "0 8 0 40" "after it no line in the directory is older than 13 x 24 h; the file of three days has its 8 other lines; access.log has 40 blank lines"
check "$(in_log_dir 'sh /tools/load.sh R')" "600 600 0" "the 600 requests written meanwhile each have their line, once; no NUL byte in any file of the log"
# 3b. The proxy is started again and finds the file there: it holds it with O_APPEND. The same again.
compose restart app > /dev/null 2>&1
for _ in $(seq 1 30); do
  compose exec -T app wget -q -O /dev/null -T 2 --header 'x-forwarded-proto: https' http://127.0.0.1:8801/v1/meta 2> /dev/null && break
  sleep 1
done
# (It opens the file at the first line it writes.)
check "$(ask -A "$agent" 'http://app:8801/made-up/started-again') $(flags)" "200 O_APPEND" "started again, the proxy holds the access.log it found with O_APPEND"
check "$(set_back 40)" 40 "40 more of its lines are given a time of 20 days ago"
under_load E 600
table
check "$(did "$said")" "removed 0 (0 deleted whole, 0 written anew), blanked 40; 0 that were not as read" "cleaned while the proxy was writing: 40 lines of access.log written over with spaces, the 40 blank ones skipped"
check "$(too_old) $(of access.log 7) $(in_log_dir 'sh /tools/load.sh E')" "0 80 600 600 0" "after it no line is older than 13 x 24 h; access.log has 80 blank lines; the 600 requests written meanwhile each have their line, once; no NUL byte"
# 3c. The proxy stopped for 20 days: every line of access.log is from before the stop, and so are three rolled-off
# files nothing deleted. The cleaning runs while the proxy is stopped; then the proxy is started and writes.
compose stop app > /dev/null 2>&1
docker run --rm --network none --user 10001:10001 -v "$volume:/log" "$image" sh -c '
  now=$1 day=86400; umask 077
  for k in 21 22 23; do
    t=$((now - k * day))
    for h in 3 2 1; do printf "{\"ts\":\"%s.000Z\",\"status\":200,\"peer\":\"192.0.2.10\",\"cf_connecting_ip\":\"203.0.113.77\",\"user_agent\":\"ke-proxy-log-check/1 (made up, before the stop)\",\"path\":\"/made-up/before-the-stop\"}\n" "$(date -u -d "@$((t - h * 3600))" +%Y-%m-%dT%H:%M:%S)"; done > "/log/access-$(date -u -d "@$t" +%Y-%m-%dT%H-%M-%S).000-time.log"
  done
  # And the stop cut the proxy off in the middle of a line: the last line of access.log is not ended.
  printf "{\"ts\":\"%s.000Z\",\"status\":200,\"peer\":\"192.0.2.10\",\"user_agent\":\"ke-proxy-log-check/1 (made up, cut off by the st" "$(date -u -d "@$((now - 20 * day))" +%Y-%m-%dT%H:%M:%S)" >> /log/access.log' sh "$(date +%s)"
lines=$(set_back 1000000)
table
check "$(too_old)" $((lines + 9)) "the proxy stopped 20 days: all $lines lines of access.log (the last one cut off, not ended) and the 9 of three rolled-off files are older than 13 x 24 h"
said=$(cleaning)
table
check "$(did "$said")" "removed 9 (3 deleted whole, 0 written anew), blanked $lines; 0 that were not as read" "cleaned while the proxy was stopped: the three files deleted, every line of access.log written over with spaces, the one that is not ended too"
check "$(too_old) $(of access.log 2)" "0 0" "after it no line in the directory is older than 13 x 24 h"
compose start app > /dev/null 2>&1
for _ in $(seq 1 30); do
  compose exec -T app wget -q -O /dev/null -T 2 --header 'x-forwarded-proto: https' http://127.0.0.1:8801/v1/meta 2> /dev/null && break
  sleep 1
done
check "$(docker run --rm --network "${project}_default" "$image" sh -c 'i=0; while [ $i -lt 20 ]; do curl -sS -o /dev/null -w "%{http_code}\n" -A "ke-proxy-log-check/1 (made up, load S $i)" "http://app:8801/made-up/load/S/$i"; i=$((i + 1)); done' | grep -c '^200$' || true)" 20 "sent: 20 requests to the proxy started again"
said=$(cleaning)
table
check "$(too_old) $(in_log_dir 'sh /tools/load.sh S') $(of access.log 3) $(in_log_dir "grep -c '^  *{\"ts\"' /log/access.log") $(did "$said")" "0 20 20 0 0 1 removed 0 (0 deleted whole, 0 written anew), blanked 0; 0 that were not as read" "the proxy writes on after the blank lines: its 20 lines are there, no NUL byte; the first line it wrote follows the spaces of the line that was not ended and is read by its time; cleaned again, nothing is older than 13 x 24 h and nothing is written over"
# 3d. The access log switched off (for the directory the same as a proxy taken back to before it had one): nothing
# writes there, rolls or deletes. A file all of whose lines are too old, one with two that are, and access.log
# with five.
sed '/# The access log: from here/,/# The access log: to here/d' "$work/deploy/proxy/Caddyfile" > "$work/off"
cat "$work/off" > "$work/deploy/proxy/Caddyfile"
compose exec -T app caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile > /dev/null 2>&1
check "$(ask -A "ke-proxy-log-check/1 (made up, load O 1)" 'http://app:8801/made-up/load/O/1') $(in_log_dir 'sh /tools/load.sh O' | cut -d' ' -f1)" "200 0" "the access log switched off: the proxy answers, and writes no line"
docker run --rm --network none --user 10001:10001 -v "$volume:/log" "$image" sh -c '
  now=$1 day=86400; umask 077
  line() { printf "{\"ts\":\"%s.000Z\",\"status\":200,\"peer\":\"192.0.2.10\",\"cf_connecting_ip\":\"203.0.113.77\",\"user_agent\":\"ke-proxy-log-check/1 (made up, switched off)\",\"path\":\"/made-up/switched-off\"}\n" "$(date -u -d "@$1" +%Y-%m-%dT%H:%M:%S)"; }
  name() { echo "/log/access-$(date -u -d "@$1" +%Y-%m-%dT%H-%M-%S).000-time.log"; }
  t=$((now - 12 * day - 3600)); { line $((t - 3 * 3600 - day)); line $((t - 2 * 3600 - day)); line $((t - 3600 - day)); line $((t - day)); } > "$(name "$t")"
  t=$((now - 5 * day - 3600)); { line $((now - 14 * day)); line $((now - 14 * day + 60)); line $((now - 2 * day)); line $((now - 2 * day + 60)); } > "$(name "$t")"
  for k in 1 2 3 4 5; do line $((now - 15 * day + k)); done >> /log/access.log
  for k in 1 2 3; do line $((now - day + k)); done >> /log/access.log' sh "$(date +%s)"
table
check "$(too_old)" 11 "switched off: 11 lines in the directory are older than 13 x 24 h (4 in one file, 2 in another, 5 in access.log)"
said=$(cleaning)
table
check "$(did "$said")" "removed 6 (1 deleted whole, 1 written anew), blanked 5; 0 that were not as read" "cleaned with the access log switched off: one file deleted, one written anew without its two lines, five lines of access.log written over"
check "$(too_old) $(nul) $(in_log_dir 'cat /log/access*.log | grep -c "switched off" || true')" "0 0 5" "after it no line in the directory is older than 13 x 24 h, the 5 lines of those that are not are there, and there is no NUL byte"

# 4. Nothing that was sent is anywhere: the log, the files rolled off it (the lines of 1 and 2 are in one now), the
# container's own output.
hits() { echo "$(in_log_dir "grep -c -F '\"path\":\"$1\"}' /log/$rolled || true") of them in the file rolled off; what was sent: $(in_log_dir "grep -c -i -E '$2' /log/access.log || true") $(in_log_dir "cat /log/access-*.log | grep -c -i -E '$2' || true") $(docker logs "$proxy" 2>&1 | grep -c -i -E "$2" || true)"; }
check "$(hits '/c/[cred]' "$sent_calendar")" "$((${#calendar[@]} + $(wrote '/c/[cred]') + 1)) of them in the file rolled off; what was sent: 0 0 0" "the made-up calendar secret: in the log, in the files rolled off, in the container's output, 0 times; /c/[cred] is there"
check "$(hits '/v1/device-codes/[cred]' "$sent_pairing")" "$((${#pairing[@]} + $(wrote '/v1/device-codes/[cred]') + 1)) of them in the file rolled off; what was sent: 0 0 0" "the made-up pairing codes: in the log, in the files rolled off, in the container's output, 0 times; /v1/device-codes/[cred] is there"
check "$(hits '/v1/oauth/requests/[cred]' "$sent_authorisation")" "$((${#authorisation[@]} + $(wrote '/v1/oauth/requests/[cred]') + 1)) of them in the file rolled off; what was sent: 0 0 0" "the made-up authorisation request's number: in the log, in the files rolled off, in the container's output, 0 times; /v1/oauth/requests/[cred] is there"
check "$(in_log_dir 'cat /log/* | grep -c -i MADEUP || true')" 0 "none of the made-up strings is anywhere in the log directory"
check "$(docker logs "$proxy" 2>&1 | grep -c -i MADEUP || true)" 0 "none of them is in the container's own output (docker's log of it)"
check "$(docker logs "$proxy" 2>&1 | grep -c -E '"(path|user_agent|cf_connecting_ip)":' || true)" 0 "no line of the access log is in the container's own output"
check "$(in_log_dir 'stat -c "%a %u:%g" /log /log/access.log' | tr '\n' ' ')" "700 10001:10001 600 10001:10001 " "the directory is 0700 and the file 0600, both the proxy's user's"
if [ "$show" = 1 ]; then
  echo "the lines (made-up requests; the network of this run is $peer):"
  printf '%s\n' "$log"
  echo "the files after the roll (made up, but for access.log and the one rolled off in this run): lines, and the age of the oldest line in days"
  awk -v now="$now" '{ printf "  %-44s %4d  %6s\n", $1, $2, ($2 > 0 ? sprintf("%.2f", (now - $4) / 86400) : "-") }' "$work/table"
fi

if [ "$failed" = 0 ]; then echo "proxy-log-check: all hold, on $image"; else echo "proxy-log-check: NOT all hold, on $image" >&2; fi
exit "$failed"
