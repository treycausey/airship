#!/usr/bin/env bash
# Model-checks verification/Shelf.tla (docs/2026-12-03-shelf-proof-plan.md).
#
# Passes only when:
#   - the design (Shelf.cfg) has no error: every invariant and both liveness properties hold;
#   - each reachability probe is violated in the design (the design run is not vacuous);
#   - each broken variant (broken_*.cfg) fails, and fails on the rule it names (not a parse error or another rule).
#
# Usage: [TLC_WORKERS=4] [TLC_HEAP=4g] bash verification/check.sh [--if-available]
#   TLC_WORKERS and TLC_HEAP bound every TLC run (default 4 workers, 4 GB heap) so the machine stays usable.
#   --if-available: exit 0 with a SKIP line when no tla2tools.jar or java is found.
# The jar: $TLA2TOOLS_JAR, else ~/.cache/tla/tla2tools-1.7.4.jar (or any tla2tools*.jar there).
# Exit codes: 0 as expected, 1 an expectation failed, 2 no jar or java.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
optional=0
[ "${1:-}" = "--if-available" ] && optional=1

missing() {
  if [ "$optional" = 1 ]; then echo "SKIP  model check: $*"; exit 0; fi
  echo "ERROR: $*" >&2
  exit 2
}

find_jar() {
  local c
  for c in "${TLA2TOOLS_JAR:-}" "$HOME/.cache/tla/tla2tools-1.7.4.jar" "$HOME"/.cache/tla/tla2tools*.jar; do
    [ -n "$c" ] && [ -f "$c" ] && { echo "$c"; return; }
  done
}

command -v java >/dev/null 2>&1 || missing "java is not on PATH"
JAR="$(find_jar)"
[ -n "$JAR" ] && [ -f "$JAR" ] || missing "no tla2tools.jar (set TLA2TOOLS_JAR)"

BOUND=()
command -v timeout >/dev/null 2>&1 && BOUND=(timeout 1200)

WORK="$(mktemp -d "${TMPDIR:-/tmp}/shelf-tla.XXXXXX")" || exit 1
trap 'rm -rf "$WORK"' EXIT
cp "$here/Shelf.tla" "$WORK/"

# tlc NAME CFG: runs TLC, leaves its output in $WORK/NAME.out.
tlc() {
  (cd "$WORK" && "${BOUND[@]}" java "-Xmx${TLC_HEAP:-4g}" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers "${TLC_WORKERS:-4}" \
    -metadir "$WORK/meta-$1" -config "$2" Shelf.tla) >"$WORK/$1.out" 2>&1
  rm -rf "$WORK/meta-$1"
}
passed() { /usr/bin/grep -q '^Model checking completed. No error has been found' "$1"; }
states() { /usr/bin/grep -E '^[0-9]+ states generated' "$1" | tail -1 | sed -E 's/ states generated, ([0-9]+) distinct states found.*/ generated, \1 distinct/'; }
# broke OUT RULE: TLC reported exactly this rule broken.
broke() {
  case "$2" in
    EveryWaiterEnds | EveryOpenReceipted) /usr/bin/grep -q 'Temporal properties were violated' "$1" ;;
    *) /usr/bin/grep -q "^Error: Invariant $2 is violated" "$1" ;;
  esac
}
depth() { /usr/bin/grep -cE '^State [0-9]+:' "$1"; }

failed=0
echo "TLC: $JAR"

tlc design "$here/Shelf.cfg"
if passed "$WORK/design.out"; then
  echo "PASS  design: all invariants and liveness hold ($(states "$WORK/design.out"))"
else
  failed=1
  echo "FAIL  design: TLC output:"
  /usr/bin/grep -vE '^(Progress|Starting|Computing|Checking temporal|Finished checking|Parsing|Semantic)' "$WORK/design.out" | head -80
fi

# The design once more with MaxPushTries = 2: a definite push failure is retried once, and every rule still holds.
sed -e 's/^  MaxPushTries = 1$/  MaxPushTries = 2/' "$here/Shelf.cfg" >"$WORK/design_push2.cfg"
if ! /usr/bin/grep -q '^  MaxPushTries = 2$' "$WORK/design_push2.cfg"; then
  failed=1
  echo "FAIL  design_push2: Shelf.cfg has no 'MaxPushTries = 1' line to raise"
else
  tlc design_push2 "$WORK/design_push2.cfg"
  if passed "$WORK/design_push2.out"; then
    echo "PASS  design with MaxPushTries=2: all invariants and liveness hold ($(states "$WORK/design_push2.out"))"
  else
    failed=1
    echo "FAIL  design with MaxPushTries=2: TLC output:"
    /usr/bin/grep -vE '^(Progress|Starting|Computing|Checking temporal|Finished checking|Parsing|Semantic)' "$WORK/design_push2.out" | head -80
  fi
fi

# The design's constants, with one probe invariant: each must be violated.
for probe in ProbeNeverOpened ProbeNeverSuperseded ProbeNeverBehind; do
  sed -e '/^INVARIANTS/,$d' "$here/Shelf.cfg" >"$WORK/$probe.cfg"
  printf 'INVARIANTS\n  %s\n' "$probe" >>"$WORK/$probe.cfg"
  tlc "$probe" "$WORK/$probe.cfg"
  if broke "$WORK/$probe.out" "$probe"; then
    echo "REACH $probe: reached in $(depth "$WORK/$probe.out") states"
  else
    failed=1
    echo "FAIL  probe $probe was not reached: the design run may be vacuous"
    tail -20 "$WORK/$probe.out"
  fi
done

for cfg in "$here"/broken_*.cfg; do
  name="$(basename "$cfg" .cfg)"
  rule="$(awk '/^(INVARIANTS|PROPERTIES)/ {getline; print $1; exit}' "$cfg")"
  tlc "$name" "$cfg"
  if broke "$WORK/$name.out" "$rule"; then
    echo "BREAK $name: $rule violated, trace of $(depth "$WORK/$name.out") states"
  else
    failed=1
    echo "FAIL  $name should break $rule and did not:"
    tail -25 "$WORK/$name.out"
  fi
done

if [ "$failed" != 0 ]; then
  echo "RESULT: failed"
  exit 1
fi
echo "RESULT: as expected"
