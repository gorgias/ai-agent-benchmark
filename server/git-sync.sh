# shellcheck shell=bash
# server/git-sync.sh — the ONE way the capture machine pulls master. Sourced (not executed) by
# pipeline.sh, publish.sh, deploy-on-merge.sh and capture.sh, from the repository root.
#
# WHY A SHARED FILE (2026-10-08). Every script used to pull on its own, most of them with
# `git pull --rebase --autostash … || true`. The machine keeps local changes to TRACKED ledgers it
# writes during the night (runner/driver-triage.json, runner/eval-scores.json), and when master
# changed the same file the autostash re-apply collided and git wrote
#     <<<<<<< Updated upstream … ======= … >>>>>>> Stashed changes
# into it. Nothing noticed: publish.sh `git add`ed the file and the 2026-10-05 board (#335) carried
# the markers to master. From then on every run pulled a driver-triage.json that is not JSON, and
# balance.mjs and healthcheck.mjs both crashed parsing it — capture produced nothing on 10-06,
# 10-07 and 10-08 while the run still "finished". sync_master now always ends in heal_conflicts,
# and verify-data.js refuses to publish a tree that still holds markers.

type say >/dev/null 2>&1 || say() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

# A merge-conflict marker at the start of a line. `=======` alone is left out on purpose: Markdown
# and generated text use it legitimately; the opening and closing markers never appear otherwise.
CONFLICT_MARKER_RE='^(<<<<<<<|>>>>>>>) '

# heal_conflicts — leave NO conflict in the working tree, whatever produced it.
#   1. unmerged paths (a stash re-apply that collided): keep the LOCAL side — the stash holds what
#      this machine wrote tonight, which is newer than master's copy — or master's if that fails;
#   2. any tracked file that still carries markers: restore master's copy, unless master's copy is
#      itself broken (then it is reported, and verify-data.js blocks the publish).
heal_conflicts() {
  local f healed=0
  for f in $(git diff --name-only --diff-filter=U 2>/dev/null); do
    # A ledger is merged entry by entry, so master's new entries survive next to tonight's.
    if node runner/ledger-merge.js "$f" >/dev/null 2>&1; then
      say "healed $f: merged master's entries with this machine's"
    else
      git checkout --theirs -- "$f" >/dev/null 2>&1 || git checkout HEAD -- "$f" >/dev/null 2>&1 || true
    fi
    healed=$((healed+1))
  done
  git reset -q >/dev/null 2>&1 || true
  for f in $(git grep -lE "$CONFLICT_MARKER_RE" -- . ':!*.md' 2>/dev/null); do
    if git show "HEAD:$f" 2>/dev/null | grep -qE "$CONFLICT_MARKER_RE"; then
      say "WARN $f carries conflict markers on master itself — the publish gate will refuse it"
      continue
    fi
    git checkout HEAD -- "$f" >/dev/null 2>&1 && healed=$((healed+1)) \
      && say "healed $f: conflict markers left by a stash restore — kept master's copy"
  done
  [ "$healed" -gt 0 ] && say "heal_conflicts: resolved $healed path(s)"
  return 0
}

# continue_rebase_on_ledgers: finish a rebase that stopped ONLY on the machine's JSON ledgers.
#
# WHY (2026-12-18, PLTIRS-13958). The daytime capture checkpoints commit runner/driver-triage.json.
# A board PR merged during the day changes it too, so the rebase at PUBLISH START stopped there,
# sync_master aborted it, and the night was judged and baked on the old master. Its pull request
# then conflicted with master and could not merge (#425, #428). runner/ledger-merge.js merges a
# ledger entry by entry; any other conflicted path still aborts the rebase, as before.
# Returns 0 when the rebase completed, non-zero when the caller must abort it.
in_rebase() { [ -d "$(git rev-parse --git-path rebase-merge 2>/dev/null)" ]; }
continue_rebase_on_ledgers() {
  local f u n=0
  in_rebase || return 1                                       # the pull failed before rebasing (network, …)
  while in_rebase; do
    n=$((n+1)); [ "$n" -le 200 ] || return 1                 # one step per local commit; never spin
    u=$(git diff --name-only --diff-filter=U 2>/dev/null)
    for f in $u; do
      node runner/ledger-merge.js "$f" >/dev/null 2>&1 || { say "sync_master: $f conflicts and is not a ledger"; return 1; }
      say "sync_master: merged $f entry by entry"
    done
    # A step whose merged result is already on master has nothing left to commit: skip it.
    if git diff --cached --quiet 2>/dev/null; then
      GIT_EDITOR=true git rebase --skip >/dev/null 2>&1 || true
    else
      GIT_EDITOR=true git rebase --continue >/dev/null 2>&1 || true
    fi                                                        # a new stop loops again
  done
  return 0
}

# sync_master — pull master WITHOUT silently giving up.
#
# WHY (2026-09-04): every pull site here was `git pull --rebase --autostash … || true`, and the
# machine sat 12 commits behind master for days while every run looked healthy. --autostash stashes
# TRACKED modifications only; this machine also holds UNTRACKED capture files, and when master
# carries a file of the same name git aborts with "untracked working tree files would be overwritten
# … Aborting". The `|| true` swallowed it, so fixes pushed to master never reached the worker.
#
# Captures are the product, so nothing here deletes them: stash INCLUDING untracked, pull, restore.
# Do NOT call this while capture is writing files: the stash briefly removes untracked captures
# from the working tree.
sync_master() {
  local before after stashed=0
  before=$(git rev-parse --short HEAD 2>/dev/null || echo "?")
  if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
    git stash push -u -q -m "pipeline-prepull-$(date -u +%s)" >/dev/null 2>&1 && stashed=1
  fi
  if git pull --rebase origin master >/dev/null 2>&1 || continue_rebase_on_ledgers; then
    after=$(git rev-parse --short HEAD 2>/dev/null || echo "?")
    [ "$before" != "$after" ] && say "synced master $before -> $after" || true
  else
    git rebase --abort >/dev/null 2>&1 || true
    say "WARN sync_master: pull failed, staying on $before (behind $(git rev-list --count HEAD..origin/master 2>/dev/null || echo '?') commits)"
  fi
  if [ "$stashed" = "1" ]; then
    if ! git stash pop -q >/dev/null 2>&1; then
      # The pop collided with a file master now carries. Untracked files stashed with -u live in
      # the stash's third parent, so that is where a local capture has to be recovered from —
      # `git checkout stash@{0} -- .` reads the TRACKED tree and silently restores nothing.
      local restored=0 kept=0 f
      for f in $(git show --name-only --pretty=format: "stash@{0}^3" 2>/dev/null); do
        if git cat-file -e "HEAD:$f" 2>/dev/null; then
          kept=$((kept+1))          # master already carries this conversation; its copy stands
        else
          git checkout "stash@{0}^3" -- "$f" >/dev/null 2>&1 && restored=$((restored+1))
        fi
      done
      heal_conflicts
      git stash drop -q >/dev/null 2>&1 || true
      say "sync_master: stash restore collided — restored $restored local capture(s), $kept already on master"
    fi
  fi
  heal_conflicts
}
