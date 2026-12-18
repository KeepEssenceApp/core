#!/bin/sh
# Checks deploy/proxy-log-clean.sh on this machine, with files that are made up (deploy/README.md, "代理的访问日志").
#
#   deploy/proxy-log-clean-check.sh             one line for each thing checked; status 0 when all of them hold
#   AWK=gawk deploy/proxy-log-clean-check.sh    the same, the script finding that awk under the name `awk`
#   SH=dash deploy/proxy-log-clean-check.sh     the same, the script run by that shell (default: sh)
#
# No proxy, no docker: directories of made-up log files in a temporary directory, the script run on each, and what
# is left compared, byte for byte, with what should be. Which line is too old is said here another way than the
# script says it: the lines carry one of four times, made by `date`, and are told apart by the words in them.
# What it checks of access.log needs /proc/self/fd (Linux); elsewhere those are left out and the last line says so.
# The proxy itself, writing while its log is cleaned, is in deploy/proxy-log-check.sh.
# Everything it makes is in that temporary directory, removed when it ends. No address or name in it is real.
set -u
LC_ALL=C
export LC_ALL

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
clean=${CLEAN:-$here/proxy-log-clean.sh}
shell=${SH:-sh}
top=$(mktemp -d "${TMPDIR:-/tmp}/ke-clean-check.XXXXXX") || exit 2
top=$(CDPATH= cd -- "$top" && pwd -P)
trap 'chmod -R u+rwx "$top" 2> /dev/null; rm -rf "$top"' EXIT
failed=0
skipped=0
ok() { printf 'ok    %s\n' "$1"; }
no() { printf 'FAIL  %s\n' "$1"; failed=1; }
check() { if [ "$1" = "$2" ]; then ok "$3"; else no "$3 (is: $1; should be: $2)"; fi; }
umask 077

if [ -n "${AWK:-}" ]; then
  mkdir "$top/awk"
  ln -s "$(command -v "$AWK")" "$top/awk/awk" || exit 2
  PATH="$top/awk:$PATH"
  export PATH
fi
which_awk=
for how in "-W version" --version -version; do
  which_awk=$(awk $how 2>&1 < /dev/null | head -n 1)
  case "$which_awk" in *[0-9].[0-9]* | *version\ [0-9]*) break ;; esac
  which_awk=
done
[ -n "$which_awk" ] || which_awk="an awk that does not say its version"
which_sh=$(readlink -f "$(command -v "$shell")" 2> /dev/null || command -v "$shell")

# Four times, as the proxy writes one: 20 days ago, 13 days and two minutes ago, ten minutes short of 13 days ago,
# an hour ago. The first two are too old.
now=$(date +%s)
at() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%S 2> /dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%S; }
t_ancient=$(at $((now - 20 * 86400)))
t_over=$(at $((now - 13 * 86400 - 120)))
t_under=$(at $((now - 13 * 86400 + 600)))
t_fresh=$(at $((now - 3600)))
# One line: $1 its time, $2 a word (`old…` for a line that is to go, `new…` for one that is to stay), $3 a number.
line() { printf '{"ts":"%s.000Z","status":200,"peer":"192.0.2.10","cf_connecting_ip":"203.0.113.77","user_agent":"made-up %s %s","path":"/made-up/%s"}\n' "$1" "$2" "${3:-0}" "$2"; }
ancient() { line "$t_ancient" old "${1:-0}"; }
over() { line "$t_over" old-by-two-minutes "${1:-0}"; }
under() { line "$t_under" new-by-ten-minutes "${1:-0}"; }
fresh() { line "$t_fresh" new "${1:-0}"; }
rolled() { echo "access-$(date -u -d "@$1" +%Y-%m-%dT%H-%M-%S 2> /dev/null || date -u -r "$1" +%Y-%m-%dT%H-%M-%S).000-${2:-time}.log"; }
# What should be left of a rolled-off file: its lines that are to stay, nothing else.
stays() { grep 'made-up new' "$1" || true; }
# What should be left of access.log: the lines that are to go, each as many spaces.
spaced() { awk '/made-up old/ { gsub(/./, " ") } { print }' "$1"; }
same() { if cmp -s "$1" "$2"; then echo same; else echo different; fi; }
# The script on directory $1 (and `--dry-run` before it when $2 is that): what it printed in $top/said, its status.
run() {
  "$shell" "$clean" ${2:+"$2"} "$1" > "$top/said" 2> "$top/said.err"
  echo $?
}
said() { sed -n 's/^proxy-log-clean: [^:]*: //p' "$top/said"; }
count() { ls -A "$1" | wc -l | tr -d ' '; }

if [ "$(id -u)" = 0 ]; then
  mkdir "$top/refuse"
  check "$("$shell" "$clean" "$top/refuse" > /dev/null 2> "$top/said.err"; echo "$? $(grep -c '^proxy-log-clean: refused, nothing was changed: not as root' "$top/said.err")")" "2 1" "refused: as root"
  echo "proxy-log-clean-check: as root that is all that can be checked: the script refuses to run as root. Run this as another user." >&2
  exit 1
fi

# 1. Files rolled off.
d=$top/rolled
mkdir "$d"
f_all=$d/$(rolled $((now - 15 * 86400)))
{ ancient 1; ancient 2; over 3; } > "$f_all"
f_some=$d/$(rolled $((now - 12 * 86400)))
{ ancient 1; over 2; under 3; fresh 4; fresh 5; } > "$f_some"
f_none=$d/$(rolled $((now - 2 * 86400)) size)
{ under 1; fresh 2; } > "$f_none"
f_blank=$d/$(rolled $((now - 11 * 86400)))
{ printf '%s\n' "                    " ""; over 1; printf '   \n'; fresh 2; printf '\n'; fresh 3; } > "$f_blank"
f_only_blank=$d/$(rolled $((now - 10 * 86400)))
printf '%s\n' "          " "" "    " > "$f_only_blank"
# A line whose time cannot be read goes with the dated line before it; before the first, with that one.
f_undated=$d/$(rolled $((now - 9 * 86400)))
{ echo 'made-up old cut off at the head'; ancient 1; echo '{"ts":"made-up old no time'; fresh 2; echo 'made-up new garbage after a line that stays'; echo '{"ts":"2026-1 made-up new, cut off in its time'; } > "$f_undated"
f_undated_stays=$d/$(rolled $((now - 8 * 86400)))
{ echo 'made-up new cut off at the head'; fresh 1; ancient 2; echo 'made-up old garbage after a line that goes'; } > "$f_undated_stays"
# No line with a time at all: by the file's own time.
f_notime_old=$d/$(rolled $((now - 7 * 86400)))
printf '%s\n' 'made-up old garbage' 'made-up old more garbage' > "$f_notime_old"
touch -t "$(date -u -d "@$((now - 14 * 86400))" +%Y%m%d%H%M 2> /dev/null || date -u -r $((now - 14 * 86400)) +%Y%m%d%H%M)" "$f_notime_old"
f_notime_new=$d/$(rolled $((now - 6 * 86400)))
printf '%s\n' 'made-up new garbage' > "$f_notime_new"
# NUL bytes among the lines (what a file shortened from outside is left with): left out when it is written anew.
f_nul=$d/$(rolled $((now - 5 * 86400)) size_1)
{ over 1; printf '\000\000\000\000'; fresh 2; printf '\000\000\n'; fresh 3; } > "$f_nul"
# Another zone than UTC: 13 days and two minutes ago, written as the time eleven hours ahead; and one that only
# looks too old until its zone is reckoned in.
f_zone=$d/$(rolled $((now - 4 * 86400)))
{
  printf '{"ts":"%s.000+1100","status":200,"user_agent":"made-up old in another zone","path":"/made-up"}\n' "$(at $((now - 13 * 86400 - 120 + 11 * 3600)))"
  printf '{"ts":"%s.000-05:00","status":200,"user_agent":"made-up new in another zone","path":"/made-up"}\n' "$(at $((now - 13 * 86400 + 600 - 5 * 3600)))"
} > "$f_zone"
# What is left of a line that was being written over when the script was cut off: it begins with a space and
# carries no time. And a line with spaces before it, which is read by the time it carries.
f_cut=$d/$(rolled $((now - 3 * 86400)))
{ printf '        ,"user_agent":"made-up old what is left","path":"/made-up/old"}\n'; printf '   '; fresh 1; fresh 2; } > "$f_cut"
# Names that are not the proxy's: never read, never written.
for other in access-made-up.log accessory.log access.log.1 access-2026-12-18T00-00-00.000-time.log.gz access-2026-12-18T00-00-00.000-time_x.log notes.txt; do ancient 1 > "$d/$other"; done
mkdir "$d/$(rolled $((now - 30 * 86400)))" "$top/outside"
ancient 1 > "$top/outside/target.log"
ln -s "$top/outside/target.log" "$d/$(rolled $((now - 31 * 86400)))"
mkdir "$top/expect"
for f in "$f_some" "$f_blank" "$f_undated" "$f_undated_stays" "$f_nul" "$f_zone" "$f_cut"; do tr -d '\000' < "$f" | stays /dev/stdin > "$top/expect/${f##*/}"; done
cksum "$f_none" "$f_notime_new" "$d"/access-made-up.log "$d"/accessory.log "$d"/access.log.1 "$d"/*.gz "$d"/*_x.log "$d"/notes.txt "$top/outside/target.log" > "$top/untouched.before"
ls -A "$d" | sort > "$top/names.before"

check "$(run "$d" --dry-run)" 0 "rolled off, --dry-run: status 0"
check "$(said)" "lines older than 312 h: a run would have removed 16 from 12 rolled-off files (3 deleted whole, 7 written anew) and blanked 0 in access.log; not blanked: 0 that were not as read; 18 lines kept, 8 blank lines skipped, 5 other names left alone" "rolled off, --dry-run: it says what a run would do, in numbers"
check "$(ls -A "$d" | sort | cmp -s - "$top/names.before" && cksum "$f_none" "$f_notime_new" "$d"/access-made-up.log "$d"/accessory.log "$d"/access.log.1 "$d"/*.gz "$d"/*_x.log "$d"/notes.txt "$top/outside/target.log" | cmp -s - "$top/untouched.before" && cksum "$f_all" > /dev/null && echo unchanged)" unchanged "rolled off, --dry-run: no file was changed, made or deleted"
check "$(run "$d")" 0 "rolled off: status 0"
check "$(said)" "lines older than 312 h: this run has removed 16 from 12 rolled-off files (3 deleted whole, 7 written anew) and blanked 0 in access.log; not blanked: 0 that were not as read; 18 lines kept, 8 blank lines skipped, 5 other names left alone" "rolled off: it says what it did, in numbers"
check "$(cat "$top/said" "$top/said.err" | grep -c -e 'made-up old' -e 'made-up new' -e '"ts"' || true) $(wc -l < "$top/said" | tr -d ' ')" "0 1" "rolled off: what it printed is one line, and nothing of a line of the log is in it"
check "$([ -e "$f_all" ] || [ -e "$f_only_blank" ] || [ -e "$f_notime_old" ] || echo gone)" gone "a file whose lines are all too old, one of blank lines only, and one without a time that was last written 14 days ago: deleted"
check "$(same "$f_some" "$top/expect/${f_some##*/}")" same "a file with some lines too old: those are gone, the others are there byte for byte, under the same name"
check "$(ls -ln "$f_some" | awk '{ print $1, $3 }')" "-rw------- $(id -u)" "the file written anew is 0600 and this user's"
check "$(same "$f_blank" "$top/expect/${f_blank##*/}")" same "blank lines are not lines: they are left out when the file is written anew, and the line that is too old with them"
check "$(same "$f_undated" "$top/expect/${f_undated##*/}")" same "a line whose time cannot be read goes with the line before it that is too old, and stays with one that is not; before the first dated line, it goes with that one"
check "$(same "$f_undated_stays" "$top/expect/${f_undated_stays##*/}")" same "the same the other way round: it stays before a first line that stays, and goes after a line that goes"
check "$(same "$f_nul" "$top/expect/${f_nul##*/}")" same "NUL bytes in a rolled-off file are left out when it is written anew; the lines around them are judged as they are"
check "$(same "$f_zone" "$top/expect/${f_zone##*/}")" same "a time in another zone than UTC is reckoned in UTC"
check "$(same "$f_cut" "$top/expect/${f_cut##*/}")" same "what a run that was cut off left of a line (it begins with a space and carries no time) is gone; a line with spaces before it is read by its own time and stays as it is"
check "$(cksum "$f_none" "$f_notime_new" "$d"/access-made-up.log "$d"/accessory.log "$d"/access.log.1 "$d"/*.gz "$d"/*_x.log "$d"/notes.txt "$top/outside/target.log" | cmp -s - "$top/untouched.before" && echo untouched)" untouched "not touched: a file with no line too old, one without a time written today, six names that are not the proxy's, and what a link with a rolled-off file's name points to"
check "$(ls -A "$d" | grep -c '^\.proxy-log-clean' || true)" 0 "no working file is left in the directory"
check "$(cat "$f_some" "$f_none" "$f_blank" "$f_undated" "$f_undated_stays" "$f_notime_new" "$f_nul" "$f_zone" "$f_cut" | grep -c 'made-up old' || true) $(run "$d" > /dev/null; said | sed 's/ (.*//')" "0 lines older than 312 h: this run has removed 0 from 9 rolled-off files" "after it no line that was to go is in a rolled-off file, and a second run removes nothing"

# 2. access.log.
if [ -e /proc/self/fd/0 ]; then
  d=$top/live
  mkdir "$d"
  l=$d/access.log
  { ancient 1; over 2; echo 'made-up old garbage after a line that goes'; under 3; fresh 4; } > "$l"
  spaced "$l" > "$top/expect/live"
  before=$(ls -ln "$l" | awk '{ print $1, $5 }') inode=$(ls -i "$l" | awk '{ print $1 }')
  check "$(run "$d" --dry-run) $(same "$l" "$top/expect/live") $(said | cut -d';' -f1)" "0 different lines older than 312 h: a run would have removed 0 from 0 rolled-off files (0 deleted whole, 0 written anew) and blanked 3 in access.log" "access.log, --dry-run: it says 3 lines would be blanked, and blanks none"
  check "$(run "$d")" 0 "access.log: status 0"
  check "$(said)" "lines older than 312 h: this run has removed 0 from 0 rolled-off files (0 deleted whole, 0 written anew) and blanked 3 in access.log; not blanked: 0 that were not as read; 2 lines kept, 0 blank lines skipped, 0 other names left alone" "access.log: it says what it did, in numbers"
  check "$(same "$l" "$top/expect/live")" same "access.log: each line that is too old is spaces now, as many as it had bytes, its line end kept; the others are as they were, byte for byte"
  check "$(ls -ln "$l" | awk '{ print $1, $5 }') $(ls -i "$l" | awk '{ print $1 }') $(tr -cd '\000\t' < "$l" | wc -c | tr -d ' ') $(count "$d")" "$before $inode 0 1" "access.log: the same file, of the same length, 0600; no NUL byte and no tab in it; nothing else in the directory"
  check "$(run "$d") $(said | sed 's/.*in access.log; //') $(same "$l" "$top/expect/live")" "0 not blanked: 0 that were not as read; 2 lines kept, 3 blank lines skipped, 0 other names left alone same" "a second run: the blank lines are skipped, not lines whose time cannot be read; nothing is changed"
  # Blank lines at the head, then a line without a time: it goes with the dated line that follows, not with a blank.
  { cat "$top/expect/live" | sed -n '1,3p'; echo 'made-up new garbage before a line that stays'; fresh 5; } > "$l"
  cp "$l" "$top/expect/live2"
  check "$(run "$d") $(same "$l" "$top/expect/live2") $(said | sed 's/.*in access.log; //')" "0 same not blanked: 0 that were not as read; 2 lines kept, 3 blank lines skipped, 0 other names left alone" "after blank lines, a line whose time cannot be read stays with the line that follows it: a blank line pulls nothing with it"
  # NUL bytes, and a last line that is not ended. A line with a NUL byte in it is read by its time and written
  # over whole; NUL bytes before a line are not part of it; a last line that is too old and not ended is written
  # over as far as it goes, and no line end is added.
  nul_line() { printf '{"ts":"%s.000Z","user_agent":"made-up %s with a NUL \000 in it"}\n' "$1" "$2"; }
  open_line() { printf '{"ts":"%s.000Z","user_agent":"made-up %s not ended' "$1" "$2"; }
  { ancient 1; nul_line "$t_ancient" old; over 2; fresh 3; printf '\000\000\000'; fresh 4; nul_line "$t_fresh" new; open_line "$t_ancient" old; } > "$l"
  { ancient 1 | tr -c '\n' ' '; nul_line "$t_ancient" old | tr -c '\n' ' '; over 2 | tr -c '\n' ' '; fresh 3; printf '\000\000\000'; fresh 4; nul_line "$t_fresh" new; open_line "$t_ancient" old | tr -c '\n' ' '; } > "$top/expect/live3"
  before=$(wc -c < "$l" | tr -d ' ')
  check "$(run "$d") $(said | sed 's/.*and blanked //; s/ lines kept.*//')" "0 4 in access.log; not blanked: 0 that were not as read; 3" "a line with a NUL byte in it and a last line that is not ended are judged as any other: the 4 that are too old are written over, 3 stay"
  check "$(same "$l" "$top/expect/live3") $(wc -c < "$l" | tr -d ' ')" "same $before" "… the file has its length; the NUL byte of the line that was too old is a space; the last line is spaces as far as it went, with no line end added; the NUL bytes before and in a line that stays are as they were"
  # The proxy writes on: its next line follows those spaces on one line.
  fresh 5 >> "$l"
  fresh 5 >> "$top/expect/live3"
  check "$(run "$d") $(said | sed 's/.*and blanked //; s/ lines kept.*//') $(same "$l" "$top/expect/live3")" "0 0 in access.log; not blanked: 0 that were not as read; 4 same" "a line written after those spaces is on one line with them: it is read by its own time and stays; nothing is changed"
  { ancient 1; open_line "$t_fresh" new; } > "$l"
  { ancient 1 | tr -c '\n' ' '; open_line "$t_fresh" new; } > "$top/expect/live7"
  check "$(run "$d") $(said | sed 's/.*and blanked //; s/ lines kept.*//') $(same "$l" "$top/expect/live7")" "0 1 in access.log; not blanked: 0 that were not as read; 1 same" "a last line that is not ended and not too old (one the proxy is writing) is left as it is"
  { fresh 1; ancient 2; printf 'made-up old cut off before its time'; } > "$l"
  { fresh 1; ancient 2 | tr -c '\n' ' '; printf 'made-up old cut off before its time' | tr -c '\n' ' '; } > "$top/expect/live8"
  check "$(run "$d") $(said | sed 's/.*and blanked //; s/ lines kept.*//') $(same "$l" "$top/expect/live8")" "0 2 in access.log; not blanked: 0 that were not as read; 1 same" "a last line that is not ended and carries no time goes with the line before it"
  # What a run that was cut off in the middle of a line left of it: spaces, then the rest of the line.
  { ancient 1 | tr -c '\n' ' '; printf '        ,"user_agent":"made-up old what is left","path":"/made-up/old"}\n'; fresh 2; } > "$l"
  { ancient 1 | tr -c '\n' ' '; printf '        ,"user_agent":"made-up old what is left","path":"/made-up/old"}\n' | tr -c '\n' ' '; fresh 2; } > "$top/expect/live9"
  check "$(run "$d") $(said | sed 's/.*and blanked //; s/ lines kept.*//') $(same "$l" "$top/expect/live9")" "0 1 in access.log; not blanked: 0 that were not as read; 1 same" "what a run that was cut off left of a line (it begins with a space and carries no time) is written over, though the line after it stays"
  # Told to end (TERM, as systemd tells a service that is stopped) while it is writing over lines: it writes over
  # what it has begun. Here every dd the script starts first sends TERM to the script and to the shell it is in.
  mkdir "$top/told"
  real=$(command -v dd)
  cat > "$top/told/dd" << EOF
#!/bin/sh
kill -TERM "\$(awk '{ print \$4 }' "/proc/\$PPID/stat")" "\$PPID" 2> /dev/null
exec "$real" "\$@"
EOF
  chmod +x "$top/told/dd"
  { i=1; while [ "$i" -le 40 ]; do ancient "$i"; i=$((i + 1)); done; fresh 41; } > "$l"
  spaced "$l" > "$top/expect/live10"
  check "$(PATH="$top/told:$PATH"; export PATH; run "$d") $(said | sed 's/.*and blanked //; s/ in access.log.*//') $(same "$l" "$top/expect/live10")" "0 40 same" "told to end (TERM) while it writes over 40 lines: all 40 are written over, it says so and ends with status 0"
  # Many runs of lines, none at a block's edge: every second line too old, 6000 lines, more than 1 MB.
  awk -v old="$t_ancient" -v new="$t_fresh" 'BEGIN { pad = "x"; while (length(pad) < 200) pad = pad pad; for (i = 1; i <= 6000; i++) printf "{\"ts\":\"%s.000Z\",\"status\":200,\"user_agent\":\"made-up %s %d\",\"path\":\"/made-up/%s\"}\n", (i % 2 ? old : new), (i % 2 ? "old" : "new"), i, substr(pad, 1, 60 + i % 97) }' > "$l"
  spaced "$l" > "$top/expect/live4"
  check "$(run "$d") $(said | sed 's/.*and blanked //; s/ in access.log.*//') $(same "$l" "$top/expect/live4")" "0 3000 same" "6000 lines, every second one too old: 3000 runs of one line each are written over, each where it stands, and the 3000 others are as they were"
  # Started with SIGPIPE ignored, as systemd starts a service unless it is told otherwise: a tail whose reader
  # has left is then given an error, not the signal. Five runs of one line each, and after them more than a
  # pipe holds, so that each tail is still writing when its reader leaves.
  { i=1; while [ "$i" -le 5 ]; do ancient "$i"; fresh "$i"; i=$((i + 1)); done; sed -n '1,1600p' "$top/expect/live4" | grep 'made-up new'; } > "$l"
  spaced "$l" > "$top/expect/live11"
  check "$(trap '' PIPE; run "$d") $(said | sed 's/.*and blanked //; s/ in access.log.*//') $(same "$l" "$top/expect/live11") $(wc -l < "$top/said" | tr -d ' ') $(wc -c < "$top/said.err" | tr -d ' ')" "0 5 same 1 0" "started with SIGPIPE ignored (as systemd starts a service by default): the 5 lines are written over all the same, and it prints its one line and nothing else"
  # Read again before it is written over. The first time the script has the checksum of a run taken, one byte of
  # that run is changed in the file (by a `cksum` put before the real one on PATH): that run is left, and counted.
  mkdir "$top/shim"
  real=$(command -v cksum)
  cat > "$top/shim/cksum" << EOF
#!/bin/sh
sum=\$("$real")
n=\$(cat "$top/shim/n" 2> /dev/null || echo 0)
echo \$((n + 1)) > "$top/shim/n"
if [ "\$n" = 0 ]; then sh "$top/shim/do"; fi
printf '%s\n' "\$sum"
EOF
  chmod +x "$top/shim/cksum"
  { ancient 1; ancient 2; ancient 3; fresh 4; over 5; over 6; fresh 7; } > "$l"
  awk 'NR == 5 || NR == 6 { gsub(/./, " ") } { print }' "$l" | sed '1 s/^{"ts"/{"tX"/' > "$top/expect/live5"
  echo "printf X | dd of='$l' bs=1 seek=3 conv=notrunc 2> /dev/null" > "$top/shim/do"
  rm -f "$top/shim/n"
  check "$(PATH="$top/shim:$PATH"; export PATH; run "$d") $(said | sed 's/.*and blanked //; s/; [0-9]* lines kept.*//') $(same "$l" "$top/expect/live5")" "0 2 in access.log; not blanked: 3 that were not as read same" "a run of lines that is not, when read again, what was judged is not written over, and is counted; the next run of lines is"
  # The file is rolled off between the reading and the writing: what is written lands in the file that was read.
  { ancient 1; over 2; fresh 3; } > "$l"
  spaced "$l" > "$top/expect/live6"
  moved=$d/$(rolled "$now")
  fresh 9 > "$top/expect/live6.new"
  echo "mv '$l' '$moved'; cp '$top/expect/live6.new' '$l'" > "$top/shim/do"
  rm -f "$top/shim/n"
  check "$(PATH="$top/shim:$PATH"; export PATH; run "$d") $(same "$moved" "$top/expect/live6") $(same "$l" "$top/expect/live6.new")" "0 same same" "access.log rolled off between the reading and the writing: the lines are written over in the file that was read, under its new name, and the new access.log is not touched"
  rm -f "$moved"
  # A link under the name access.log is not followed.
  rm -f "$l"
  ln -s "$top/outside/target.log" "$l"
  check "$(run "$d") $(said | sed 's/.*skipped, //') $(cksum < "$top/outside/target.log")" "0 1 other names left alone $(ancient 1 | cksum)" "a link under the name access.log is not followed: what it points to is as it was"
  rm -f "$l"
else
  skipped=19
fi

# 3. What it refuses: status 2, and nothing changed.
d=$top/refuse
mkdir "$d" "$top/not mine"
ancient 1 > "$d/access.log"
ln -s "$d" "$top/link"
refused() {
  status=$(cd "$top" && "$shell" "$clean" "$@" > "$top/said" 2> "$top/said.err"; echo $?)
  echo "$status $(grep -c '^proxy-log-clean: refused, nothing was changed: ' "$top/said.err") $(wc -c < "$top/said" | tr -d ' ')"
}
check "$(refused)" "2 1 0" "refused: no directory"
check "$(refused refuse)" "2 1 0" "refused: a path that is not absolute"
check "$(refused / ; refused /tmp)" "2 1 0
2 1 0" "refused: the root, and a directory directly under it"
check "$(refused /etc/made-up; refused /usr/local/made-up; refused /var/log)" "2 1 0
2 1 0
2 1 0" "refused: a directory of the system"
check "$(refused "$d/"; refused "$top/./refuse"; refused "$top/refuse/../refuse")" "2 1 0
2 1 0
2 1 0" "refused: a path with a / at its end, with /./ or with /../ in it"
check "$(refused "$top/not there")" "2 1 0" "refused: a directory that is not there"
check "$(refused "$top/link")" "2 1 0" "refused: a link to the directory"
check "$(refused "$d" "$d")" "2 1 0" "refused: two directories"
check "$(refused --all "$d")" "2 1 0" "refused: an option it does not know"
mkdir "$top/few"
for tool in "$shell" awk tr dd tail head wc find ls id date rm mv cat grep sed; do ln -s "$(command -v "$tool")" "$top/few/$tool" 2> /dev/null; done
check "$(PATH="$top/few"; export PATH; refused "$d")" "2 1 0" "refused: a tool it needs is not there (here: cksum)"
check "$(ancient 1 | cmp -s - "$d/access.log" && echo unchanged)" unchanged "after all of those the file in the directory is as it was"
theirs=$(for o in /var/local /var/empty /var/opt; do if [ -d "$o" ] && [ ! -L "$o" ] && [ "$(ls -ldn "$o" | awk '{ print $3 }')" != "$(id -u)" ]; then echo "$o"; break; fi; done)
check "$(refused "${theirs:-/var/local}"; grep -c 'belongs to uid' "$top/said.err")" "2 1 0
1" "refused: a directory that belongs to another user (${theirs:-/var/local})"

if [ "$failed" = 0 ]; then
  echo "proxy-log-clean-check: all hold, with $which_sh and $which_awk$([ "$skipped" = 0 ] || echo "; $skipped checks of access.log were NOT made: there is no /proc/self/fd here")"
else
  echo "proxy-log-clean-check: NOT all hold, with $which_sh and $which_awk" >&2
fi
exit "$failed"
