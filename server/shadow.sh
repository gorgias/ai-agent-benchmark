#!/bin/bash
# Isolated experiment. Never invokes the public baker, publisher or git.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../runner"
umask 077
export RUN_DATE="${RUN_DATE:-$(date -u +%F)}"
root=$(node --input-type=module -e 'import { ROOT } from "./missions.js"; console.log(ROOT)')
case "${1:-}" in
  plan) exec node tools/shadow-plan.mjs ;;
  pilot|full)
    suite=$1
    shift
    if (( $# == 0 )); then echo 'Provide verified storefront keys' >&2; exit 1; fi
    for key in "$@"; do [[ $key =~ ^[a-zA-Z0-9._-]+$ && $key != -* ]] || exit 1; done
    unset THEME_KEYS MAX_CONVERSATIONS
    if [[ $suite == pilot ]]; then
      for variant in 0 1; do
        SHADOW_VARIANT=$variant node run.js --shadow --pilot --headed --serial --store "$@"
      done
    else
      node run.js --shadow --headed --serial --store "$@"
    fi
    ;;
  score) ;;
  *) echo 'Usage: bash server/shadow.sh plan, pilot|full STORE... or score' >&2; exit 1 ;;
esac
mkdir -p "$root"
batch=$(mktemp -d "$root/batch.XXXXXXXX")
node eval-pack.js "$batch" 12 --shadow
if [[ -n ${ANTHROPIC_API_KEY:-} ]]; then
  status=0
  node judge-api.mjs "$batch" || status=$?
  node eval-merge.js "$batch" --shadow
  node tools/shadow-board.mjs
  exit "$status"
else
  echo "Blind batches prepared at $batch. No API key, judgement pending."
  node tools/shadow-board.mjs
fi
