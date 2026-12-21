#!/usr/bin/env bash
# Probe table for check-release-inputs.sh, run in a throwaway repository.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
d="$(mktemp -d)"; cd "$d"
git init -q -b main . && git -c user.email=a@b -c user.name=t commit -q --allow-empty -m one
git update-ref refs/remotes/origin/main HEAD; git tag v1.2.3
git -c user.email=a@b -c user.name=t commit -q --allow-empty -m two; git tag v9.9.9
git branch -q web-revamp-main; git update-ref refs/remotes/origin/web-revamp-main HEAD; git tag v8.8.8
git checkout -q -b other; git -c user.email=a@b -c user.name=t commit -q --allow-empty -m three; git tag v7.7.7
fail=0
t() { want=$1; shift; bash "$here/check-release-inputs.sh" "$@" >/dev/null 2>&1; got=$?; if { [ "$want" = ok ] && [ $got -ne 0 ]; } || { [ "$want" = no ] && [ $got -eq 0 ]; }; then echo "FAIL: $*"; fail=1; fi; }
t ok 1.2.3 false signed
t ok 1.2.3 true unsigned
t ok 1.2.3 false none
t no 1.2.4 false none        # tag missing
t ok 9.9.9 false none        # reachable from origin/web-revamp-main (branch-only shortcut)
t ok 8.8.8 false none
t no 7.7.7 false none        # on neither main nor web-revamp-main
t no v1.2.3 false none       # leading v
t no 1.2.3 maybe none        # not boolean
t no 1.2.3 false unsigned    # legacy index, flag off
t no 1.2.3 true signed       # flag on but index signed
t no 1.2.3 false weird       # unrecognised state
[ $fail -eq 0 ] && echo "release input probes ok"; exit $fail
