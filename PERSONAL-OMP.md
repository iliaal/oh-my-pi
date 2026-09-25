# Personal omp build

The `personal/omp-all-in` branch starts at upstream `main` and carries these local changes:

- #13242: release committed transcript caches.
- #13243: avoid scanning unchanged transcript history on repaint.
- #13244: skip unused streaming extension and RPC event work.
- #13245: reuse HUD hit maps until the rendered rows change.
- #12837: preserve the preceding child report on a data-less yield.
- A local system-prompt wording fix.

From this worktree, run `bash scripts/personal-omp-update.sh` to fetch upstream, rebase the patch stack, run checks, build a standalone executable, smoke-test it, and atomically switch `~/.bun/bin/omp`. The previous installed release stays on disk. If a rebase conflicts, resolve it, run `git rebase --continue`, then rerun the script.

Git drops commits whose patches are already upstream, including patches merged under a different commit ID. The script prints `git range-diff` so you can inspect changed or missing patches. A semantically equivalent or faster upstream implementation cannot be identified reliably from commit history; review the relevant tests and benchmark before removing such a patch.
