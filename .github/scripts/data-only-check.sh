#!/usr/bin/env bash
# data-only-check.sh <base-sha> <head-sha>: fail unless the change is nightly data only.
#
# WHY (PLTIRS-13958, 11/12/2026). The nightly publish PR is opened by the GitHub App
# gorgias-benchmark-publisher, which may merge its own pull requests past the approval rule of
# default-branch-protection. That bypass is only acceptable for data: the capture machine runs
# server/*.sh and runner/*.js from master every night, so code must still get a human review.
# This check is required by the "protect main" ruleset, which has no bypass.
#
# Allowed: captured conversations, scores, the baked board and pages, and the store count gen.js
# writes into brand/howto.html. runner/vendors.js is code,
# but the nightly sourcing step appends verified stores to it; those additions are allowed only
# in the exact shape server/source-merchants.mjs writes: added comments, blank lines and
# single-line store rows with plain string values. Any removed or edited line fails.
set -euo pipefail
export LC_ALL=C                              # match bytes, the same on every runner

base=$1 head=$2
mb=$(git merge-base "$base" "$head")

DATA='^(runner/results/.+\.json|runner/eval-scores\.json|runner/driver-triage\.json|board\.json|conv-text\.json|(report|takeaways)(-archive)?\.html)$'
# One store row, as source-merchants.mjs writes it. Values are double-quoted with no quote or
# backslash inside, so nothing can end the string early.
S='"[^"\\]*"'
ROW="^  \\{ key: \"[a-z0-9-]+\", vendor: $S, store: \"[a-z0-9-]+\", url: \"https://[^\"\\\\[:space:]]+\", widget: \"[a-z0-9-]+\", candidate: true(, todo: $S)? \\}, // auto-sourced .*$"
COMMENT='^  //.*$'
# JavaScript also ends a line at CR, U+2028 and U+2029, but "read" splits only on LF. Any of
# them inside an added line could end a comment early and start code, so they always fail.
JS_EOL=$'\r|\xe2\x80\xa8|\xe2\x80\xa9'
CTRL='[[:cntrl:]]'                           # tabs, escapes and other control bytes: none expected

# brand/howto.html is a hand-written page, but gen.js writes the store count into it between
# <!--STAT_STORES--> markers. Blank every marker value that is a plain number (or the em dash
# placeholder) on both sides; what is left must be byte-for-byte unchanged.
DASH=$'\xe2\x80\x94'
howto_norm() {                               # howto_norm <commit>
  git cat-file blob "$1:brand/howto.html" \
    | sed -E "s#<!--([A-Z_]+)-->([0-9,]*|$DASH)<!--/([A-Z_]+)-->#<!--\\1--><!--/\\3-->#g"
}

bad=0
while IFS= read -r f; do
  [[ $f =~ $DATA ]] && continue
  if [ "$f" = brand/howto.html ]; then
    if ! git cat-file -e "$mb:$f" 2>/dev/null || ! git cat-file -e "$head:$f" 2>/dev/null; then
      echo "::error file=$f::added or deleted"; bad=1
    elif ! cmp -s <(howto_norm "$mb") <(howto_norm "$head"); then
      echo "::error file=$f::changes more than the baked numbers between <!--KEY--> markers"; bad=1
    fi
    continue
  fi
  if [ "$f" = runner/vendors.js ]; then
    # The file header ("diff --git", "index", "---", "+++") comes before the first "@@". After
    # it, every line is judged by its first character only: an added line whose content starts
    # with "++" shows as "+++..." and must not be mistaken for a header.
    # A NUL byte makes git call the file binary and print no hunk, and "read" drops NUL bytes
    # anyway, so a file with any NUL fails before its lines are read.
    if ! git cat-file -e "$head:$f" 2>/dev/null; then
      echo "::error file=$f::deleted"; bad=1; continue
    fi
    if git cat-file blob "$head:$f" | tr -d '\000' | cmp -s - <(git cat-file blob "$head:$f"); then :; else
      echo "::error file=$f::contains a NUL byte"; bad=1; continue
    fi
    in_body=0
    while IFS= read -r line; do
      if [ "$in_body" = 0 ]; then
        case $line in @@*) in_body=1 ;; esac
        continue
      fi
      case $line in
        @@*) ;;                                # next hunk
        '\ No newline at end of file') ;;
        -*) echo "::error file=$f::removed or edited line: ${line:1}"; bad=1 ;;
        +*)
          l=${line:1}
          if [[ $l =~ $JS_EOL ]]; then
            echo "::error file=$f::added line contains a hidden line break (CR, U+2028 or U+2029)"; bad=1
          elif [[ $l =~ $CTRL ]]; then
            echo "::error file=$f::added line contains a control character"; bad=1
          elif ! { [ -z "$l" ] || [[ $l =~ $COMMENT ]] || [[ $l =~ $ROW ]]; }; then
            echo "::error file=$f::line is not an auto-sourced store row or comment: $l"; bad=1
          fi
          ;;
        *) echo "::error file=$f::unexpected diff line: $line"; bad=1 ;;
      esac
    done < <(git diff -U0 --text --no-renames --no-color --no-ext-diff "$mb" "$head" -- "$f")
    # No hunk at all: a deleted file, a binary or mode-only change. None of those is a row addition.
    [ "$in_body" = 1 ] || { echo "::error file=$f::no line-by-line diff to check (deleted, binary or mode-only change)"; bad=1; }
    continue
  fi
  echo "::error file=$f::not a nightly data file"
  bad=1
done < <(git diff --name-only --no-renames "$mb" "$head")

if [ "$bad" = 0 ]; then
  echo "data only: OK"
else
  echo "This pull request changes more than nightly data, so it needs a human review."
fi
exit "$bad"
