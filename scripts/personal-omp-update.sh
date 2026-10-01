#!/usr/bin/env bash
set -Eeuo pipefail
shopt -s inherit_errexit

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR
REPO_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd -P)"
readonly REPO_DIR
readonly BRANCH="personal/omp-all-in"
readonly UPSTREAM_REF="${OMP_UPSTREAM_REF:-origin/main}"

stage=""
smoke_home=""
link_tmp=""

cleanup() {
	[[ -z "${stage}" ]] || rm -rf -- "${stage}"
	[[ -z "${smoke_home}" ]] || rm -rf -- "${smoke_home}"
	[[ -z "${link_tmp}" ]] || rm -f -- "${link_tmp}"
}

main() {
	cd -- "${REPO_DIR}"
	local current_branch changes
	current_branch=$(rtk proxy git symbolic-ref --quiet --short HEAD)
	if [[ "${current_branch}" != "${BRANCH}" ]]; then
		printf 'Run this from the %s worktree.\n' "${BRANCH}" >&2
		return 1
	fi
	changes=$(rtk proxy git status --porcelain --untracked-files=normal)
	if [[ -n "${changes}" ]]; then
		printf 'Commit or move worktree changes before updating omp.\n' >&2
		return 1
	fi

	local old_base old_head upstream_head head old_target release_root release link native_fingerprint native_stamp native_file recorded_fingerprint
	old_base=$(rtk proxy git merge-base HEAD "${UPSTREAM_REF}")
	old_head=$(rtk proxy git rev-parse HEAD)
	rtk proxy git fetch --no-tags origin main
	upstream_head=$(rtk proxy git rev-parse --verify --end-of-options "${UPSTREAM_REF}^{commit}")
	rtk proxy git rebase --empty=drop "${upstream_head}"
	printf '\nPatch changes after upstream sync:\n'
	rtk proxy git range-diff "${old_base}..${old_head}" "${upstream_head}..HEAD"
	printf '\nReview the range-diff for dropped or changed behavior. Git automatically drops exact upstream patches; semantic replacements need review.\n'

	rtk proxy bun install --frozen-lockfile
	native_fingerprint=$(rtk proxy git ls-tree -r HEAD -- .cargo Cargo.lock Cargo.toml bun.lock crates packages/natives rust-toolchain.toml scripts/bazel-natives.ts | sha256sum)
	native_fingerprint=${native_fingerprint%% *}
	native_stamp=$(rtk proxy git rev-parse --git-path personal-omp-native-stamp)
	native_file="${REPO_DIR}/packages/natives/native/pi_natives.linux-x64-modern.node"
	recorded_fingerprint=""
	if [[ -f "${native_stamp}" ]]; then
		IFS= read -r recorded_fingerprint <"${native_stamp}"
	fi
	if [[ ! -f "${native_file}" || "${recorded_fingerprint}" != "${native_fingerprint}" ]]; then
		rtk proxy bun run build:native
		printf '%s\n' "${native_fingerprint}" >"${native_stamp}"
	fi
	rtk proxy bun run check
	rtk proxy bun test \
		packages/tui/test/transcript-container.test.ts \
		packages/tui/test/transcript-committed-release.test.ts \
		packages/coding-agent/test/rpc-subagents.test.ts \
		packages/coding-agent/test/agent-session-message-update-queue.test.ts \
		packages/coding-agent/test/subagent-hud-render.test.ts \
		packages/coding-agent/test/sdk-yield-report.test.ts \
		packages/coding-agent/test/tools/yield-extraction.test.ts \
		packages/coding-agent/test/task/parked-subagent-session-release.test.ts
	rtk proxy bun --cwd=packages/coding-agent run build

	head=$(rtk proxy git rev-parse HEAD)
	release_root="${XDG_DATA_HOME:-${HOME}/.local/share}/omp-local/releases"
	link="${BUN_INSTALL:-${HOME}/.bun}/bin/omp"
	if [[ ! -L "${link}" ]]; then
		printf 'Expected an existing omp symlink at %s; refusing to replace it.\n' "${link}" >&2
		return 1
	fi
	old_target=$(readlink -- "${link}")
	mkdir -p -- "${release_root}"
	stage=$(mktemp -d -- "${release_root}/.all-in-stage.XXXXXXXX")
	smoke_home=$(mktemp -d)
	link_tmp="${link}.all-in.$$"
	trap cleanup EXIT
	cp -- packages/coding-agent/dist/omp "${stage}/omp"
	chmod 755 -- "${stage}/omp"
	env HOME="${smoke_home}" XDG_DATA_HOME="${smoke_home}/.local/share" "${stage}/omp" --version
	env HOME="${smoke_home}" XDG_DATA_HOME="${smoke_home}/.local/share" "${stage}/omp" --help >/dev/null
	env HOME="${smoke_home}" XDG_DATA_HOME="${smoke_home}/.local/share" "${stage}/omp" stats --summary >/dev/null
	env HOME="${smoke_home}" XDG_DATA_HOME="${smoke_home}/.local/share" "${stage}/omp" --smoke-test
	rtk proxy bun scripts/install-tests/yield-report.ts "${stage}/omp"

	release="${release_root}/all-in-$(date -u +%Y%m%dT%H%M%SZ)-${head:0:10}"
	mv -T -- "${stage}" "${release}"
	stage=""
	ln -s -- "${release}/omp" "${link_tmp}"
	mv -Tf -- "${link_tmp}" "${link}"
	if ! env HOME="${smoke_home}" XDG_DATA_HOME="${smoke_home}/.local/share" "${link}" --smoke-test; then
		ln -s -- "${old_target}" "${link_tmp}"
		mv -Tf -- "${link_tmp}" "${link}"
		printf 'The active omp smoke test failed; restored %s.\n' "${old_target}" >&2
		return 1
	fi
	printf 'Installed %s at %s (previous: %s).\n' "${head}" "${link}" "${old_target}"
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] && main "$@"
