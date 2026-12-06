#!/usr/bin/env bash
# Probe table for check-release-inputs.sh, run in a throwaway repository.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
d="$(mktemp -d)"; cd "$d"
git init -q -b main . && git -c user.email=a@b -c user.name=t commit -q --allow-empty -m one
git update-ref refs/remotes/origin/main HEAD; git tag v1.2.3
git -c user.email=a@b -c user.name=t commit -q --allow-empty -m two; git tag v9.9.9
fail=0
t() { want=$1; shift; bash "$here/check-release-inputs.sh" "$@" >/dev/null 2>&1; got=$?; if { [ "$want" = ok ] && [ $got -ne 0 ]; } || { [ "$want" = no ] && [ $got -eq 0 ]; }; then echo "FAIL: $*"; fail=1; fi; }
t ok 1.2.3 false signed
t ok 1.2.3 true unsigned
t ok 1.2.3 false none
t no 1.2.4 false none        # tag missing
t no 9.9.9 false none        # not reachable from main
t no v1.2.3 false none       # leading v
t no 1.2.3 maybe none        # not boolean
t no 1.2.3 false unsigned    # legacy index, flag off
t no 1.2.3 true signed       # flag on but index signed
t no 1.2.3 false weird       # unrecognised state
[ $fail -eq 0 ] && echo "release input probes ok"; exit $fail
