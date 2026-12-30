#!/bin/sh
# Codex for tests, linked into HELDOUT_HOME. Signed in unless `codex-out` exists there, with the quota in
# `codex-quota`. An agent writes down its arguments and works until its `.go` file exists.
cd "$HELDOUT_HOME" || exit 9
case "$1" in
  login) [ ! -f codex-out ]; exit ;;
  app-server)
    read -r init
    echo '{"id":1,"result":{}}'
    read -r initialized
    read -r query
    echo "{\"id\":2,\"result\":{\"rateLimits\":{\"primary\":$(/bin/cat codex-quota)}}}"
    exit ;;
esac
printf '%s\n' "$*" > "$HELDOUT_AGENT.args"
record=$(/bin/cat)
echo '{"type":"thread.started","thread_id":"thread"}'
case "$record" in
  *hold-for-go*) while [ ! -f "$HELDOUT_AGENT.go" ]; do /bin/sleep 0.02; done ;;
  *reject*) echo '{"type":"turn.failed","error":{"message":"permission denied"}}'; exit 1 ;;
esac
echo '{"type":"item.completed","item":{"type":"agent_message","text":"went"}}'
echo '{"type":"turn.completed"}'
