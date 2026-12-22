#!/usr/bin/env sh
if [ "$1" != "app-server" ]; then exit 2; fi
if [ -f "$0.path" ]; then printf '%s' "$PATH" > "$0.path"; fi
value=user
source=user
if [ "${PWD##*/}" = project ]; then source=project; value=project; fi
for arg in "$@"; do
  case "$arg" in
    developer_instructions=first) value=first ;;
    developer_instructions=last) value=last ;;
  esac
done
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) printf '%s\n' '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) printf '{"id":2,"result":{"config":{"developer_instructions":"%s"},"origins":{"developer_instructions":{"name":{"type":"%s"}}}}}\n' "$value" "$source" ;;
  esac
done
