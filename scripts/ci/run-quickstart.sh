#!/usr/bin/env bash
# Runs steps 1-3 of apps/docs/quickstart.mdx as written, on a fresh checkout,
# and waits for /ready. The commands come from the guide itself, so a guide that
# stops working fails here. Only `git clone` is skipped, the API is started in
# the background, and the key placeholder is replaced.
#
# VOYAGE_API_KEY may be unset: /ready on an empty database never calls the
# embedding service, so a placeholder key is enough and nothing is billed.
#
# Meant for CI: it starts, or recreates, the guide's `memongo-preview` container
# and leaves it running.
set -euo pipefail

key="${VOYAGE_API_KEY:-al-placeholder-not-a-key}"
ready_timeout_seconds="${QUICKSTART_READY_TIMEOUT_SECONDS:-300}"
# The steps file holds the key: readable by this user only, removed at the end.
umask 077
work_dir="$(mktemp -d)"
trap 'rm -rf "${work_dir}"' EXIT
steps="${work_dir}/steps.sh"
api_log="${work_dir}/api.log"

awk '
	/^## / { on = /^## [123]\./ }
	/^```bash$/ { code = on; next }
	/^```/ { code = 0 }
	code
' apps/docs/quickstart.mdx |
	sed -e '/^git clone /d' -e '/^cd memongo$/d' \
		-e "s/al-your-atlas-model-api-key/${key}/" \
		-e "s|^bun run dev\$|bun run dev >\"${api_log}\" 2>\&1 \&|" >"${steps}"

if ! grep -q '^bun run dev ' "${steps}"; then
	echo "::error::the guide no longer starts the API with 'bun run dev' in step 3"
	exit 1
fi

cat >>"${steps}" <<'WAIT'
api_pid=$!
# `bun run dev` starts a watcher that starts the server: stop all of them.
stop_tree() {
	local child
	for child in $(pgrep -P "$1"); do stop_tree "${child}"; done
	kill -TERM "$1" 2>/dev/null || true
}
trap 'stop_tree "${api_pid}"' EXIT
deadline=$((SECONDS + ready_timeout_seconds))
until curl --silent --fail --max-time 30 http://127.0.0.1:3847/ready; do
	# The watcher outlives a refused boot, so the log is the sign of one.
	if ! kill -0 "${api_pid}" 2>/dev/null || ((SECONDS >= deadline)) ||
		grep -q 'refused to start' "${api_log}"; then
		cat "${api_log}"
		echo "::error::the quickstart API did not become ready"
		exit 1
	fi
	sleep 3
done
echo
echo "quickstart: /ready answered 200"
WAIT

# A server already on the port would answer for this checkout's API.
if curl --silent --max-time 2 http://127.0.0.1:3847/health >/dev/null; then
	echo "::error::something already answers on port 3847"
	exit 1
fi

ready_timeout_seconds="${ready_timeout_seconds}" api_log="${api_log}" \
	bash -euo pipefail "${steps}"
