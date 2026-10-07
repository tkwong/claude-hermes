#!/bin/sh
set -eu
set +x
[ "$#" -ge 2 ] || exit 64
handoff=$1
handoff_dir=${handoff%/*}
shift
# macOS sh 嘅 source syntax error 可令 EXIT trap 收到 0；成功 exec 前會移除 trap。
trap '/bin/rm -f -- "${handoff:?}"; /bin/rmdir -- "${handoff_dir:?}" 2>/dev/null || :; trap - 0; exit 1' 0
trap 'exit 1' HUP INT TERM
unset HERMES_TOKEN ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_BASE_URL
if [ ! -f "$handoff" ] || [ ! -r "$handoff" ]; then
  printf '%s\n' 'lane environment handoff unavailable' >&2
  exit 1
fi
. "$handoff" 2>/dev/null
/bin/rm -f -- "${handoff:?}"
/bin/rmdir -- "${handoff_dir:?}"
trap - 0 HUP INT TERM
exec "$@"
