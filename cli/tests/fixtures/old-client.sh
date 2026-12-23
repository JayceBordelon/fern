#!/bin/sh
if [ "$1" = --version ]; then
  echo 2.1.353
  exit 0
fi
# An incompatible client must never start a chat.
: > "${0%/*}/launched"
exit 1
