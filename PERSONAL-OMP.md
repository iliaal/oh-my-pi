# Personal omp build

The `personal/omp-all-in` branch carries these local changes on top of the selected upstream revision:

- #13243: avoid scanning unchanged transcript history on repaint.
- #13244: skip unused streaming extension and RPC event work.
- #13632: release render caches of committed transcript blocks.
- The installed yield-report smoke probe, which upstream removed as unwired.

From this worktree, run `bash scripts/personal-omp-update.sh` to fetch upstream, rebase the patch stack, run checks, build a standalone executable, smoke-test it, and atomically switch `~/.bun/bin/omp`. The previous installed release stays on disk. If a rebase conflicts, resolve it, run `git rebase --continue`, then rerun the script.

To build a released version, fetch its tag and select it with `OMP_UPSTREAM_REF`:

```bash
rtk proxy git fetch origin tag v18.4.5
rtk proxy env OMP_UPSTREAM_REF=v18.4.5 CARGO_BUILD_JOBS=4 RAYON_NUM_THREADS=4 CMAKE_BUILD_PARALLEL_LEVEL=4 taskset -c 0-3 bash scripts/personal-omp-update.sh
```

Without `OMP_UPSTREAM_REF`, the script selects `origin/main`. The parked subagent session fix (#13624) is included upstream starting with 18.4.5.

Git drops commits whose patches are already upstream, including patches merged under a different commit ID. The script prints `git range-diff` so you can inspect changed or missing patches. A semantically equivalent or faster upstream implementation cannot be identified reliably from commit history; review the relevant tests and benchmark before removing such a patch.
