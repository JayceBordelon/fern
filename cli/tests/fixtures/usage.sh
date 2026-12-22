#!/bin/sh
# Each test links this executable into its own directory under each provider name.
DIR=${0%/*}
name=${0##*/}
echo "$name $*" >> "$DIR/calls"
IFS= read -r mode < "$DIR/mode"
case "$name" in
claude)
  [ "$mode" = out ] && exit 1
  printf '%s' '{"loggedIn":true,"planTier":"max"}'
  ;;
agy)
  if [ "$1" = login ]; then
    [ "$mode" = out ] && exit 1
    exit 0
  fi
  [ "$mode" = agy-fail ] && exit 1
  if [ "$mode" = busy ]; then
    : > "$DIR/busy"
    exec /bin/sleep 30
  fi
  printf '%s' '{"command":{"data":{"groups":[{"buckets":[{"id":"gemini-5h","remaining_fraction":0.75,"reset_time":"2030-01-01T00:00:00Z"},{"id":"3p-weekly","remaining_fraction":0.5}]}]}}}'
  ;;
codex)
  if [ "$1" = login ]; then
    [ "$mode" = out ] && exit 1
    exit 0
  fi
  read -r _initialize
  printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
  read -r _initialized
  read -r _request
  case "$mode" in
  codex-fail) printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"down"}}' ;;
  sparse) printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":45,"resetsAt":null}}}}' ;;
  moved) printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"rateLimits":{"planType":"pro","primary":{"windowDurationMins":300,"usedPercent":40,"resetsAt":null},"secondary":{"windowDurationMins":10080,"usedPercent":13,"resetsAt":1893456000}}}}' ;;
  *) printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"rateLimits":{"planType":"pro","primary":{"windowDurationMins":300,"usedPercent":20,"resetsAt":null},"secondary":{"windowDurationMins":10080,"usedPercent":13,"resetsAt":1893456000}}}}' ;;
  esac
  ;;
esac
