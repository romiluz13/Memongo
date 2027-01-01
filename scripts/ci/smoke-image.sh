#!/usr/bin/env bash
# Starts docker/quickstart.yml with one Memongo image, saves a synthetic memory
# and waits until a search by meaning returns it. /ready does not test the model
# key, so it alone does not show that an image can save and find a memory.
#
# Uses its own compose project and removes it, with its volumes, at the end.
set -euo pipefail

: "${MEMONGO_IMAGE:?set MEMONGO_IMAGE to the image to test}"
: "${VOYAGE_API_KEY:?set VOYAGE_API_KEY to an Atlas Model API key (al-...)}"
if [[ "${VOYAGE_API_KEY}" != al-* ]]; then
	echo "::error::VOYAGE_API_KEY is not an Atlas Model API key (expected the al- prefix)"
	exit 1
fi
export MEMONGO_IMAGE VOYAGE_API_KEY
export MEMONGO_API_PORT="${MEMONGO_API_PORT:-3847}"
export MEMONGO_API_KEY="${MEMONGO_API_KEY:-local-dev-secret}"
search_timeout_seconds="${SMOKE_SEARCH_TIMEOUT_SECONDS:-120}"
url="http://127.0.0.1:${MEMONGO_API_PORT}"
compose=(docker compose -p "memongo-smoke-$$" -f "$(dirname "$0")/../../docker/quickstart.yml")

cleanup() {
	local status=$? logs
	if ((status != 0)); then
		logs="$("${compose[@]}" logs --no-color --tail 100 2>&1 || true)"
		echo "${logs//"${VOYAGE_API_KEY}"/***}"
	fi
	"${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 ||
		echo "::warning::could not remove the smoke-test compose project"
	exit "${status}"
}
trap cleanup EXIT

post() {
	curl --silent --show-error --max-time 60 \
		-H "Authorization: Bearer ${MEMONGO_API_KEY}" \
		-H "Content-Type: application/json" \
		--write-out '\n%{http_code}' -d "$2" "${url}$1"
}

"${compose[@]}" up -d --wait --wait-timeout 600 --quiet-pull
docker image inspect --format 'image: {{.Id}} {{.Os}}/{{.Architecture}}' "${MEMONGO_IMAGE}"
curl --silent --show-error --fail --max-time 30 "${url}/ready" >/dev/null

added="$(post /v1/add '{"content":"I am allergic to peanuts.","sessionId":"smoke"}')"
if [[ "${added##*$'\n'}" != 200 ]]; then
	echo "::error::the memory was not saved: ${added}"
	exit 1
fi

# The question shares no word with the memory, so a text match cannot answer it.
start=${SECONDS}
answer=""
while ((SECONDS - start < search_timeout_seconds)); do
	answer="$(post /v1/search '{"query":"Which food must dinner avoid?","sessionKey":"smoke"}' || true)"
	if [[ "${answer##*$'\n'}" == 200 && "${answer}" == *peanuts* ]]; then
		echo "smoke: search found the saved memory after $((SECONDS - start)) s"
		exit 0
	fi
	sleep 3
done
echo "::error::the saved memory was not found by search within ${search_timeout_seconds} s; last answer: ${answer}"
exit 1
