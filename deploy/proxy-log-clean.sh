#!/bin/sh
# Takes out of the proxy's access log every line that is older than 13 x 24 h, by the time the line itself carries
# (its `ts`). It does not depend on the proxy: it works while the proxy runs, while it is stopped, after its access
# log was switched off and after its commit was rolled back (deploy/README.md, "代理的访问日志").
#
#   proxy-log-clean.sh <directory>             the directory the access log is in (KE_PROXY_LOG_DIR of the host)
#   proxy-log-clean.sh --dry-run <directory>   changes nothing, writes nothing: prints what a run would do
#
# On the host it is run every hour by a systemd timer, as the user the log belongs to, from a copy at a fixed path
# (deploy/proxy-log-clean-install.sh puts it there, with the two units). It prints numbers, never a line of the
# log, and ends with a status other than 0 when it refused to run (2) or could not do all of it (1).
#
# What it touches, and nothing else: regular files in that one directory whose names are the proxy's own,
# `access.log` and the files rolled off it (access-2026-12-18T00-00-00.000-time.log, …-size.log, with _1, _2, …
# before .log when two fell on one millisecond), and its own working file there, .proxy-log-clean.*. A link is
# never followed, a directory never entered, no other name read or written.
#
#   - A file rolled off: when all its lines are too old the file is deleted; when some are, the others are
#     written to a new file beside it, which then takes its name. The proxy never writes to a rolled-off file.
#   - access.log: the proxy may be writing to it at any moment, and this script cannot know whether it is (it is
#     kept away from docker and from every other process on purpose), so the file is always treated as being
#     written to. A line that is too old is written over where it stands with spaces, as many as it has bytes,
#     its line end kept. The file keeps its length and every later byte its place, so the proxy's next line lands
#     where it would have, whichever way the proxy holds the file. (It holds a file it made at a roll without
#     O_APPEND: shortening that file from outside leaves a run of NUL bytes before the proxy's next line, and
#     a line appended from outside is written over by it. Both measured; neither is done here.) The file is opened
#     once and read and written through that one descriptor: when the proxy rolls it off meanwhile, what is
#     written still lands in the file that was read. Just before a run of lines is written over, it is read
#     again, and written over only if it is, byte for byte, what was judged.
#   - The last line of access.log, when it is not ended (the proxy was cut off in the middle of it), is judged as
#     any other. Too old, its bytes are written over and no line end is added: it is read again first, from its
#     beginning to the end of the file, and left when the file has grown or changed. What the proxy writes next
#     then follows the spaces on one line.
#   - A blank line (spaces only, NUL bytes only, or empty) is not a line: it is skipped, counts for nothing,
#     decides nothing, and is left out when a rolled-off file is written anew.
#   - Spaces or NUL bytes before a line are not part of it: the line is read by the time it carries after them.
#   - A line that begins with a space and carries no time after its spaces is what is left of a line this script
#     was writing over when it was cut off (killed, the power gone): it is too old, as that line was.
#   - Any other line whose time cannot be read (cut off, garbage) goes or stays with the dated line before it;
#     before the first dated line of a file, with that one; in a file with no dated line at all, by the file's
#     own modification time.
#   - NUL bytes (what a file shortened from outside, or a host that went down, can leave): in access.log they are
#     written over with the line they are in; in a rolled-off file they are left out when it is written anew.
#   - While lines of access.log are being written over, the script does not end on HUP, INT or TERM: a service
#     that is stopped ends after the lines it has begun, not in the middle of one.
#
# Needs: a POSIX sh, awk (with fflush), tr, dd, tail, head, cksum, wc, find, ls, id, date, rm, mv; and for
# access.log a /proc/self/fd as Linux has it. Nothing that only GNU has. Tested with dash and mawk 1.3.4; and
# with gawk, busybox (ash, awk and the rest) and, for the files rolled off, the sh and awk of macOS.
set -u
LC_ALL=C
export LC_ALL
umask 077

# How old a line may be, in hours: 13 x 24. The gate is 14 x 24 h: the hour between two runs and the run itself
# fit in the day that is left.
older=312

refuse() {
  echo "proxy-log-clean: refused, nothing was changed: $1" >&2
  exit 2
}

dry=0
dir=
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    -*) refuse "unknown option $arg" ;;
    *)
      [ -z "$dir" ] || refuse "one directory, not two"
      dir=$arg
      ;;
  esac
done
[ -n "$dir" ] || refuse "which directory? proxy-log-clean.sh [--dry-run] <the directory of the proxy's access log>"

for tool in awk tr dd tail head cksum wc find ls id date rm mv; do
  command -v "$tool" > /dev/null 2>&1 || refuse "there is no $tool here"
done
[ "$(id -u)" != 0 ] || refuse "not as root: as the user the log belongs to"
# The directory: written out in full and plainly, not the root and not directly under it, no directory of the
# system, no link, and this user's own.
case "$dir" in
  /*) ;;
  *) refuse "$dir is not an absolute path" ;;
esac
case "$dir" in
  *//* | */./* | */../* | */. | */.. | */) refuse "$dir is not written out plainly (//, /./, /../ or a / at the end)" ;;
esac
case "$dir" in
  /*/*) ;;
  *) refuse "$dir is the root or directly under it" ;;
esac
case "$dir/" in
  /bin/* | /boot/* | /dev/* | /etc/* | /lib/* | /lib32/* | /lib64/* | /libx32/* | /proc/* | /root/* | /run/* | /sbin/* | /sys/* | /usr/*) refuse "$dir is a directory of the system" ;;
  /var/log/ | /var/lib/ | /var/tmp/ | /var/cache/ | /var/spool/ | /var/run/ | /var/backups/ | /var/mail/) refuse "$dir is a directory of the system" ;;
esac
[ ! -L "$dir" ] || refuse "$dir is a link"
[ -d "$dir" ] || refuse "$dir is not a directory"
owner=$(ls -ldn "$dir" | awk '{ print $3 }')
[ "$owner" = "$(id -u)" ] || refuse "$dir belongs to uid $owner, and this runs as uid $(id -u)"

# The time now, UTC, as the lines carry theirs.
now=$(date -u '+%Y %m %d %H %M %S')

# One program for both kinds of file. mode=filter (a file rolled off): the lines to keep go to `out`. mode=plan
# (access.log, its NUL bytes read as \001): nothing is written; each run of lines to write over is printed as
# `run <where it begins> <bytes> <lines>`, and before it, by cksum, the checksum and length of those lines as they
# were read; a last line that is not ended is a run of its own, of 0 lines. Both end with one line of numbers:
# sum <too old> <kept> <blank> <no time>.
judge='
function days(y, m, d,   a, yy, mm) {
  a = int((14 - m) / 12); yy = y + 4800 - a; mm = m + 12 * a - 3
  return d + int((153 * mm + 2) / 5) + 365 * yy + int(yy / 4) - int(yy / 100) + int(yy / 400) - 32045 - 2440588
}
function endrun() {
  if (run_lines == 0) return
  if (!dry) { fflush(); close("cksum") }
  printf "run %d %d %d\n", run_at, run_bytes, run_lines
  run_lines = 0; run_bytes = 0
}
# One line with its verdict: where it begins, its length without the line end, the line, and whether it is the
# last line of access.log, not ended.
function settle(verdict, here, len, text, open) {
  if (verdict == "drop") {
    ndrop++
    if (mode != "plan") return
    if (open) {
      endrun()
      if (!dry) { printf "%s", text | "cksum"; fflush(); close("cksum") }
      printf "run %d %d 0\n", here, len
      return
    }
    if (run_lines > 0 && here != run_at + run_bytes) endrun()
    if (run_lines == 0) run_at = here
    run_lines++; run_bytes += len + 1
    if (!dry) print text | "cksum"
  } else {
    nkeep++
    if (mode == "filter") print text > out
  }
}
BEGIN {
  split(now, n, " ")
  cutoff = days(n[1] + 0, n[2] + 0, n[3] + 0) * 86400 + n[4] * 3600 + n[5] * 60 + n[6] - older * 3600
  at = 0; last = ""; waiting = 0; over = 0
}
over { next }
{
  len = length($0); open = 0
  if (mode == "plan" && at + len + 1 > size) {
    # Not ended when the file was measured: the last line. What was written after the measuring is not looked at.
    over = 1
    if (at >= size) next
    len = size - at; $0 = substr($0, 1, len); open = 1
  }
  here = at; at += len + 1
  if ($0 ~ /^ *$/) { nblank++; next }
  # Spaces and NUL bytes before the line are not part of it.
  p = 1
  while ((c = substr($0, p, 1)) == " " || c == "\001") p++
  if (p > len) { nblank++; next }
  s = (p == 1) ? $0 : substr($0, p)
  if (substr(s, 1, 7) == "{\"ts\":\"" && substr(s, 8, 19) ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]$/) {
    t = days(substr(s, 8, 4) + 0, substr(s, 13, 2) + 0, substr(s, 16, 2) + 0) * 86400 + substr(s, 19, 2) * 3600 + substr(s, 22, 2) * 60 + substr(s, 25, 2)
    # UTC as the proxy writes it (…Z). Should a line carry another zone (+1100, -05:00), it is reckoned in.
    zone = substr(s, 27, 16); sub(/^\.[0-9]+/, "", zone)
    if (zone ~ /^[+-][0-9][0-9]:?[0-9][0-9]"/) {
      shift = substr(zone, 2, 2) * 3600 + (substr(zone, 4, 1) == ":" ? substr(zone, 5, 2) : substr(zone, 4, 2)) * 60
      t -= (substr(zone, 1, 1) == "+") ? shift : -shift
    }
    last = (t < cutoff) ? "drop" : "keep"
    # The lines before the first dated one go with it.
    for (i = 1; i <= waiting; i++) settle(last, w_here[i], w_len[i], w_text[i], w_open[i])
    waiting = 0
    settle(last, here, len, $0, open)
  } else if (substr($0, 1, 1) == " ") {
    # What is left of a line that was being written over when this script was cut off: too old, as that line was.
    settle("drop", here, len, $0, open)
  } else {
    nundated++
    if (last != "") settle(last, here, len, $0, open)
    else { waiting++; w_here[waiting] = here; w_len[waiting] = len; w_text[waiting] = $0; w_open[waiting] = open }
  }
}
END {
  # No line of the file carries a time that can be read: by the time of the file itself.
  for (i = 1; i <= waiting; i++) settle(undated, w_here[i], w_len[i], w_text[i], w_open[i])
  endrun()
  printf "sum %d %d %d %d\n", ndrop, nkeep, nblank, nundated
}'

mine="$dir/.proxy-log-clean.$$"
trap 'rm -f "$mine"' EXIT
trap 'rm -f "$mine"; exit 1' HUP INT TERM
# What a run that was cut short left behind: a working file of its own, never a file of the log.
if [ "$dry" = 0 ]; then
  for left in "$dir"/.proxy-log-clean.*; do
    if [ -f "$left" ] && [ ! -L "$left" ]; then rm -f "$left"; fi
  done
fi

stamp='[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]-[0-9][0-9]-[0-9][0-9].[0-9][0-9][0-9]'
# Is $1 the name of a file the proxy rolled off?
rolled_name() {
  case "$1" in
    access-$stamp-time.log | access-$stamp-size.log) return 0 ;;
    access-$stamp-time_[0-9]*.log | access-$stamp-size_[0-9]*.log)
      again=${1##*_}
      again=${again%.log}
      case "$again" in *[!0-9]*) return 1 ;; esac
      return 0
      ;;
  esac
  return 1
}
# The verdict on a file in which no line carries a time: too old when the file was last written 13 days ago or more.
by_its_own_time() {
  if [ -n "$(find "$1" -prune -mtime +12 2> /dev/null)" ]; then echo drop; else echo keep; fi
}
# The numbers of the `sum` line in $1, into: n_drop n_keep n_blank n_undated
numbers() {
  set -- $(printf '%s\n' "$1" | awk '$1 == "sum" { line = $0 } END { print line }')
  [ "$#" = 5 ] || return 1
  n_drop=$2 n_keep=$3 n_blank=$4 n_undated=$5
}

failed=0
files=0 deleted=0 rewritten=0 removed=0 kept=0 blank=0 others=0
blanked=0 changed=0

for file in "$dir"/access*.log; do
  name=${file##*/}
  [ "$name" != access.log ] || continue
  if ! rolled_name "$name" || [ -L "$file" ] || [ ! -f "$file" ]; then
    if [ -e "$file" ] || [ -L "$file" ]; then others=$((others + 1)); fi
    continue
  fi
  files=$((files + 1))
  if [ "$dry" = 1 ]; then out=/dev/null; else out=$mine; fi
  if ! sum=$(tr -d '\000' < "$file" | awk -v mode=filter -v dry="$dry" -v now="$now" -v older="$older" -v undated="$(by_its_own_time "$file")" -v out="$out" "$judge") || ! numbers "$sum"; then
    failed=1
    echo "proxy-log-clean: a rolled-off file could not be read to its end: left as it was" >&2
    continue
  fi
  blank=$((blank + n_blank))
  if [ "$n_keep" = 0 ] && [ $((n_drop + n_blank)) -gt 0 ]; then
    # Nothing in it is to be kept: the file goes.
    removed=$((removed + n_drop))
    deleted=$((deleted + 1))
    if [ "$dry" = 0 ]; then rm -f "$file" || failed=1; fi
  elif [ "$n_drop" -gt 0 ]; then
    removed=$((removed + n_drop))
    kept=$((kept + n_keep))
    rewritten=$((rewritten + 1))
    if [ "$dry" = 0 ]; then
      # The new file has the lines that were judged to stay, all of them, before it takes the name.
      if [ "$(wc -l < "$out")" -eq "$n_keep" ]; then
        mv -f "$out" "$file" || failed=1
      else
        failed=1
        echo "proxy-log-clean: a rolled-off file was not written anew as judged: left as it was" >&2
      fi
    fi
  else
    kept=$((kept + n_keep))
  fi
done
rm -f "$mine"

live="$dir/access.log"
if [ -L "$live" ] || { [ -e "$live" ] && [ ! -f "$live" ]; }; then
  others=$((others + 1))
elif [ -f "$live" ] && command exec 3< "$live"; then
  # Open once: every read and every write below goes to this one file, whatever becomes of its name meanwhile.
  if [ -e /proc/self/fd/3 ]; then held=/proc/self/fd/3; else held=; fi
  src=${held:-$live}
  size=$(wc -c < "$src" | tr -d ' ')
  if ! plan=$(tr '\000' '\001' < "$src" | awk -v mode=plan -v dry="$dry" -v now="$now" -v older="$older" -v undated="$(by_its_own_time "$live")" -v size="$size" "$judge") || ! numbers "$plan"; then
    failed=1
    echo "proxy-log-clean: access.log could not be read to its end: left as it was" >&2
  else
    kept=$((kept + n_keep))
    blank=$((blank + n_blank))
    if [ "$dry" = 1 ]; then
      blanked=$n_drop
    elif [ "$n_drop" -gt 0 ] && [ -z "$held" ]; then
      failed=1
      changed=$n_drop
      echo "proxy-log-clean: access.log has lines that are too old, and there is no /proc/self/fd here to write over them through: left as they were" >&2
    elif [ "$n_drop" -gt 0 ]; then
      # Each run with the checksum and the length cksum gave for it: <where> <bytes> <lines> <checksum> <length>.
      runs=$(printf '%s\n' "$plan" | awk '
        $1 == "run" && NF == 4 { r++; at[r] = $2; by[r] = $3; ln[r] = $4; next }
        NF == 2 && $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ { c++; crc[c] = $1; was[c] = $2 }
        END { if (r != c) exit 1; for (i = 1; i <= r; i++) print at[i], by[i], ln[i], crc[i], was[i] }') || runs=
      if [ -z "$runs" ]; then
        failed=1
        changed=$n_drop
        echo "proxy-log-clean: what was read of access.log could not be put beside its checksums: left as it was" >&2
      else
        # From here to the end of the writing the script is not to be ended in the middle of a line.
        trap '' HUP INT TERM
        # Below, a reader (head, dd) leaves as soon as it has what it was asked for, and the tail before it is
        # then ended by SIGPIPE, or, where that signal is ignored (systemd starts a service so unless told
        # otherwise), by an error it would print: that is what its 2> /dev/null is for.
        while read -r at by ln crc was; do
          # Read again, just before it is written over: the same bytes as were judged, or this run is left. For a
          # last line that is not ended (0 lines), that is all there is from its beginning to the end of the file.
          if [ "$ln" -gt 0 ]; then
            set -- $(tail -c +$((at + 1)) "$held" 2> /dev/null | head -n "$ln" | tr '\000' '\001' | cksum)
            each=$ln
          else
            set -- $(tail -c +$((at + 1)) "$held" | tr '\000' '\001' | cksum)
            each=1
          fi
          if [ "$was" != "$by" ] || [ "${1:-}" != "$crc" ] || [ "${2:-}" != "$by" ]; then
            changed=$((changed + each))
          elif [ "$ln" -gt 0 ]; then
            # Spaces for everything but the line ends, written where the lines stand: the bytes up to the next
            # whole block of the file one at a time, the rest block by block.
            first=$(((4096 - at % 4096) % 4096))
            [ "$first" -le "$by" ] || first=$by
            tail -c +$((at + 1)) "$held" 2> /dev/null | head -n "$ln" | tr -c '\n' ' ' | {
              if [ "$first" -gt 0 ]; then dd of="$held" conv=notrunc bs=1 seek="$at" count="$first" 2> /dev/null || exit 1; fi
              if [ "$by" -gt "$first" ]; then dd of="$held" conv=notrunc bs=4096 seek=$(((at + first) / 4096)) 2> /dev/null || exit 1; fi
            }
            set -- $(tail -c +$((at + 1)) "$held" 2> /dev/null | head -n "$ln" | tr -d ' ' | cksum)
            if [ "${2:-}" = "$ln" ]; then
              blanked=$((blanked + ln))
            else
              failed=1
              changed=$((changed + ln))
              echo "proxy-log-clean: a run of lines of access.log is not blank after it was written over" >&2
            fi
          else
            # As many spaces as it has bytes, one at a time, and not one more: no line end is there to keep.
            tail -c +$((at + 1)) "$held" 2> /dev/null | tr -c '\n' ' ' 2> /dev/null | dd of="$held" conv=notrunc bs=1 seek="$at" count="$by" 2> /dev/null
            if [ "$(tail -c +$((at + 1)) "$held" 2> /dev/null | dd bs=1 count="$by" 2> /dev/null | tr -d ' ' | wc -c | tr -d ' ')" = 0 ]; then
              blanked=$((blanked + 1))
            else
              failed=1
              changed=$((changed + 1))
              echo "proxy-log-clean: the last line of access.log, which is not ended, is not blank after it was written over" >&2
            fi
          fi
        done << EOF
$runs
EOF
        trap 'rm -f "$mine"; exit 1' HUP INT TERM
        # Lines that were not as read stay for the next run, an hour later; that is said, and is no failure yet.
      fi
    fi
  fi
  exec 3<&-
fi

if [ "$dry" = 1 ]; then did="a run would have"; else did="this run has"; fi
echo "proxy-log-clean: $dir: lines older than $older h: $did removed $removed from $files rolled-off files ($deleted deleted whole, $rewritten written anew) and blanked $blanked in access.log; not blanked: $changed that were not as read; $kept lines kept, $blank blank lines skipped, $others other names left alone"
exit "$failed"
