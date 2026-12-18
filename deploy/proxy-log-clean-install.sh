#!/bin/sh
# Puts the hourly cleaning of the proxy's access log on the host, or takes it off again (deploy/README.md,
# "代理的访问日志"). Run on the host, as root, from the checkout:
#
#   sudo deploy/proxy-log-clean-install.sh <directory>   the directory the access log is in: KE_PROXY_LOG_DIR
#   sudo deploy/proxy-log-clean-install.sh --remove      takes the timer, the service and the script off the host
#
# Installing copies three things to fixed places of the system and writes the directory, and the user and group it
# belongs to, into the service:
#
#   /usr/local/lib/keepessence/proxy-log-clean.sh              a copy of deploy/proxy-log-clean.sh
#   /etc/systemd/system/keepessence-proxy-log-clean.service    from deploy/proxy-log-clean.service
#   /etc/systemd/system/keepessence-proxy-log-clean.timer      a copy of deploy/proxy-log-clean.timer
#
# then has systemd read them, runs the service once and turns the timer on, now and at every boot. When that first
# run refuses or fails it is said here, the status is not 0, and the timer is off (also one that was on before).
# Nothing afterwards reads the checkout or deploy/.env: after a change to the script or to the directory, this is
# run again. Run twice, the result is the same.
#
#   deploy/proxy-log-clean-install.sh --root <somewhere> <directory>
#     writes the same three files under <somewhere> instead of under /, and asks nothing of systemd: for looking
#     at what would be installed, and for the tests. No root needed.
#
# Needs: a POSIX sh, sed, grep, ls, awk, id, dirname, mkdir, rmdir, cp, mv, chmod, rm; and on the host systemd
# (systemctl) and /usr/bin/setpriv (util-linux), which the service runs the script through.
set -eu
# The files are for root to write and for everyone to read, whatever the caller's own setting is.
umask 022

lib=/usr/local/lib/keepessence
units=/etc/systemd/system
name=keepessence-proxy-log-clean
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

stop() {
  echo "proxy-log-clean-install: $1" >&2
  exit 1
}

remove=0
root=
dir=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --remove) remove=1 ;;
    --root)
      [ "$#" -ge 2 ] && [ -n "$2" ] || stop "--root: under which directory?"
      root=$2
      shift
      ;;
    -*) stop "unknown option $1" ;;
    *)
      [ -z "$dir" ] || stop "one directory, not two"
      dir=$1
      ;;
  esac
  shift
done

if [ -n "$root" ]; then
  case "$root" in /*) ;; *) stop "--root $root is not an absolute path" ;; esac
  [ -d "$root" ] || stop "--root $root is not a directory"
else
  [ "$(id -u)" = 0 ] || stop "as root: sudo $0 …"
  command -v systemctl > /dev/null 2>&1 || stop "there is no systemctl here: this host does not run systemd"
  [ "$remove" = 1 ] || [ -x /usr/bin/setpriv ] || stop "there is no /usr/bin/setpriv here (it comes with util-linux): the service runs the script through it"
fi

if [ "$remove" = 1 ]; then
  [ -z "$dir" ] || stop "--remove takes no directory: it leaves the log as it is"
  if [ -z "$root" ]; then
    # The timer first, so that nothing starts the service again. Then a run that is going on is told to end and
    # waited for: it does not break off while it is writing over lines.
    systemctl disable --now "$name.timer" 2> /dev/null || true
    systemctl stop "$name.service" 2> /dev/null || true
  fi
  # With them, the copy an install that was cut off may have left beside the script, and what systemd keeps on
  # disk about the timer's last run: a later install begins anew.
  rm -f "$root$units/$name.timer" "$root$units/$name.service" "$root$lib/proxy-log-clean.sh" "$root$lib/proxy-log-clean.sh.new" "$root/var/lib/systemd/timers/stamp-$name.timer"
  rmdir "$root$lib" 2> /dev/null || true
  if [ -z "$root" ]; then
    systemctl daemon-reload
    systemctl reset-failed "$name.service" "$name.timer" 2> /dev/null || true
  fi
  echo "proxy-log-clean-install: removed. Nothing takes old lines out of the access log on this host now, and what is in the log stays as it is."
  exit 0
fi

[ -n "$dir" ] || stop "which directory? $0 <the directory of the proxy's access log>, or --remove"
case "$dir" in /*) ;; *) stop "$dir is not an absolute path" ;; esac
# It is written into a unit file as it stands: nothing in it that systemd, or sed below, would read as more than
# a character of a name.
case "$dir" in
  *[!A-Za-z0-9._/-]*) stop "$dir has a character other than letters, digits, . _ - and /" ;;
esac
case "$dir" in
  *//* | */./* | */../* | */. | */.. | */) stop "$dir is not written out plainly (//, /./, /../ or a / at the end)" ;;
esac
[ ! -L "$dir" ] || stop "$dir is a link"
[ -d "$dir" ] || stop "$dir is not a directory"
set -- $(ls -ldn "$dir" | awk '{ print $3, $4 }')
uid=$1 gid=$2
case "$uid$gid" in *[!0-9]*) stop "the owner of $dir could not be read" ;; esac
[ "$uid" != 0 ] || stop "$dir belongs to root: the log belongs to the user the proxy runs as (KE_UID), and the cleaning runs as that user"
for from in proxy-log-clean.sh proxy-log-clean.service proxy-log-clean.timer; do
  [ -f "$here/$from" ] || stop "$here/$from is not there"
done

mkdir -p "$root$lib" "$root$units"
# The script takes its place whole, by a rename: a run that is going on reads the one it began with to its end.
cp "$here/proxy-log-clean.sh" "$root$lib/proxy-log-clean.sh.new"
chmod 0755 "$root$lib/proxy-log-clean.sh.new"
mv -f "$root$lib/proxy-log-clean.sh.new" "$root$lib/proxy-log-clean.sh"
sed -e "s|@DIRECTORY@|$dir|g" -e "s|@UID@|$uid|g" -e "s|@GID@|$gid|g" "$here/proxy-log-clean.service" > "$root$units/$name.service"
cp "$here/proxy-log-clean.timer" "$root$units/$name.timer"
chmod 0644 "$root$units/$name.service" "$root$units/$name.timer"
if grep -q '@[A-Z]*@' "$root$units/$name.service"; then stop "the service was not written out whole: a word between @ signs is left in it"; fi

if [ -n "$root" ]; then
  echo "proxy-log-clean-install: written under $root for $dir, to run as $uid:$gid. Nothing was asked of systemd."
  exit 0
fi

systemctl daemon-reload
# One run now: what it prints is in the journal, and a run that refuses or fails stops here, with the timer off
# (one that an earlier install turned on would otherwise go on, with the service as it is written now).
if ! systemctl start "$name.service"; then
  systemctl --no-pager --lines=5 status "$name.service" >&2 || true
  systemctl disable --now "$name.timer" 2> /dev/null || true
  stop "the first run did not end well (above). The timer is NOT on: nothing takes old lines out of the access log on this host until this is run again and ends well."
fi
systemctl enable --now "$name.timer"
systemctl --no-pager list-timers "$name.timer" || true
echo "proxy-log-clean-install: installed for $dir, to run as $uid:$gid, every hour. What each run did: journalctl -u $name.service"
