#!/bin/sh
# The root side of "Also with the lid closed". launchd runs it with one argument, the lease: a file
# that Heldout's daemon renews while agents work. Only the age of that file counts, its content is never
# read. A lease that is a minute old allows sleep again. A lease that is gone removes this service.
lease=$1
label=${0##*/}
on=1
allow() {
  [ "$on" != 1 ] || { pmset -a disablesleep 0 && on=0; }
}
# launchd ends the service at shutdown and when the user turns it off in System Settings.
trap 'allow; exit 0' TERM INT HUP
# The setting outlives a kill and a reboot, so an earlier process may have left it on.
on=$(pmset -g | awk '$1 == "SleepDisabled" { print $2 }')
while :; do
  if ! at=$(stat -f %m "$lease" 2>/dev/null); then
    allow
    [ "$on" != 1 ] || { sleep 5; continue; }
    rm -f "${0%/PrivilegedHelperTools/*}/LaunchDaemons/$label.plist" "$0"
    launchctl bootout "system/$label"
    exit 0
  fi
  age=$(($(date +%s) - at))
  if [ "$age" -ge 0 ] && [ "$age" -lt 60 ]; then
    # A signal during the call must find it on.
    [ "$on" = 1 ] || { on=1; pmset -a disablesleep 1 || on=0; }
  elif [ "$on" = 1 ] && allow; then
    # macOS looks at the lid only when it moves. If it is closed without another display, sleep now.
    lid=$(ioreg -r -k AppleClamshellState -d 1 | grep -cE '"AppleClamshell(State|CausesSleep)" = Yes')
    [ "$lid" != 2 ] || pmset sleepnow
  fi
  # A signal ends a wait at once, but not a sleep.
  sleep 5 &
  wait $!
done
