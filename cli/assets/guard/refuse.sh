#!/bin/sh
echo "heldout: ${0##*/} did not run, because a pattern can also end other agents and the user's programs. Save the PID of what you start (\$!), then run kill with that PID." >&2
exit 126
