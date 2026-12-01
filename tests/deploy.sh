#!/usr/bin/env bash
# Tests of the Portainer stack (docker-compose.yml at the repo root):
#   1. `docker compose config` passes with dummy values and fails for each
#      required variable that is missing or empty;
#   2. a real build of the image through the compose file (linux/amd64, uid 65534, HEALTHCHECK);
#   3. a real start against a throwaway registry:2 (htpasswd, delete enabled)
#      on a network named registry_default: /healthz, UI auth, repository list, tag deletion.
#
# Usage: tests/deploy.sh [config|build|e2e|all]   (default: all)
# Needs docker (with compose), curl and jq. Uses host ports $HOST_PORT (default 15080)
# and $REG_PORT (default 15000); creates and removes the network registry_default.
set -euo pipefail

cd "$(dirname "$0")/.."

STAGE=${1:-all}
PROJECT=registry-web-ui-test
NET=registry_default
REG_NAME=registry
REG_PORT=${REG_PORT:-15000}
export HOST_PORT=${HOST_PORT:-15080}
REG_USER=registry-ui
REG_PASS=reg-$RANDOM-$RANDOM
UI_USER=admin
UI_PASS=ui-$RANDOM-$RANDOM
PUBLIC_HOST=registry.example.test
REQUIRED=(REGISTRY_UI_PUBLIC_HOST REGISTRY_UI_REGISTRY_USERNAME REGISTRY_UI_REGISTRY_PASSWORD REGISTRY_UI_USERNAME REGISTRY_UI_PASSWORD)

fails=0
pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; fails=$((fails + 1)); }
check() { # check <description> <command...>
	local desc=$1
	shift
	if "$@"; then pass "$desc"; else fail "$desc"; fi
}

jqin() { jq -e "$@" >/dev/null; } # jqin <filter> [args...] <<<json

compose() { docker compose -p "$PROJECT" -f docker-compose.yml "$@"; }

set_env() {
	export REGISTRY_UI_PUBLIC_HOST=$PUBLIC_HOST
	export REGISTRY_UI_REGISTRY_USERNAME=$REG_USER REGISTRY_UI_REGISTRY_PASSWORD=$REG_PASS
	export REGISTRY_UI_USERNAME=$UI_USER REGISTRY_UI_PASSWORD=$UI_PASS
	unset REGISTRY_UI_READ_ONLY REGISTRY_NETWORK
}

ensure_network() {
	docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
}

cleanup() {
	compose down --remove-orphans >/dev/null 2>&1 || true
	docker rm -f "$REG_NAME" >/dev/null 2>&1 || true
	docker network rm "$NET" >/dev/null 2>&1 || true
	if [[ -n ${TMP:-} ]]; then rm -rf "$TMP"; fi
}

# ---------------------------------------------------------------- 1. config
test_config() {
	echo "== docker compose config"
	ensure_network
	set_env

	local out
	if out=$(compose config --format json 2>&1); then
		pass "config passes with every required variable set"
	else
		fail "config passes with every required variable set: $out"
		return
	fi
	local svc='.services["registry-ui"]'
	jqcheck() { jq -e "$1" >/dev/null <<<"$out"; }
	check "service registry-ui builds from the repo root" jqcheck "$svc.build.context == \"$PWD\""
	check "image registry-web-ui:latest" jqcheck "$svc.image == \"registry-web-ui:latest\""
	check "pull_policy build" jqcheck "$svc.pull_policy == \"build\""
	check "container_name registry-web-ui" jqcheck "$svc.container_name == \"registry-web-ui\""
	check "restart unless-stopped" jqcheck "$svc.restart == \"unless-stopped\""
	check "port \$HOST_PORT -> 8080" jqcheck "$svc.ports[0].published == \"$HOST_PORT\" and $svc.ports[0].target == 8080"
	check "memory limit 64m" jqcheck "$svc.deploy.resources.limits.memory == \"67108864\" or $svc.deploy.resources.limits.memory == 67108864"
	check "json-file logs 10m x 5" jqcheck "$svc.logging.driver == \"json-file\" and $svc.logging.options[\"max-size\"] == \"10m\" and $svc.logging.options[\"max-file\"] == \"5\""
	check "no volume" jqcheck "($svc.volumes // []) | length == 0"
	check "no healthcheck override" jqcheck "$svc.healthcheck == null"
	check "external network registry_default" jqcheck '.networks.default.name == "registry_default" and .networks.default.external == true'
	check "REGISTRY_URL" jqcheck "$svc.environment.REGISTRY_URL == \"http://registry:5000\""
	check "REGISTRY_PUBLIC_HOST" jqcheck "$svc.environment.REGISTRY_PUBLIC_HOST == \"$PUBLIC_HOST\""
	check "credentials mapped" jqcheck "$svc.environment.REGISTRY_USERNAME == \"$REG_USER\" and $svc.environment.REGISTRY_PASSWORD == \"$REG_PASS\" and $svc.environment.UI_USERNAME == \"$UI_USER\" and $svc.environment.UI_PASSWORD == \"$UI_PASS\""
	check "READ_ONLY defaults to false" jqcheck "$svc.environment.READ_ONLY == \"false\""
	check "no REGISTRY_INSECURE nor _FILE variables" jqcheck "$svc.environment | keys | map(select(. == \"REGISTRY_INSECURE\" or endswith(\"_FILE\"))) | length == 0"

	local v
	for v in "${REQUIRED[@]}"; do
		set_env
		unset "$v"
		if out=$(compose config -q 2>&1); then fail "config fails when $v is missing"; else
			grep -q "$v" <<<"$out" && pass "config fails when $v is missing" || fail "config fails when $v is missing (error does not name it: $out)"
		fi
		export "$v="
		if compose config -q >/dev/null 2>&1; then fail "config fails when $v is empty"; else pass "config fails when $v is empty"; fi
	done
	set_env
	export REGISTRY_UI_READ_ONLY=true
	out=$(compose config --format json)
	check "REGISTRY_UI_READ_ONLY is passed through" jqcheck "$svc.environment.READ_ONLY == \"true\""
	unset REGISTRY_UI_READ_ONLY
	export REGISTRY_NETWORK=my_registry_net
	out=$(compose config --format json)
	check "REGISTRY_NETWORK overrides the external network" jqcheck '.networks.default.name == "my_registry_net" and .networks.default.external == true'
	unset REGISTRY_NETWORK

	# The example env file must name every variable the stack reads, and carry no secret.
	local names
	names=$(grep -oE '\$\{[A-Z_]+' docker-compose.yml | tr -d '${' | sort -u)
	for v in $names; do
		check "stack.env.example names $v" grep -qE "^$v=" stack.env.example
	done
	check "stack.env.example sets HOST_PORT=8080" grep -qx 'HOST_PORT=8080' stack.env.example
	check "stack.env.example has no password value" bash -c '! grep -E "^[A-Z_]*PASSWORD=." stack.env.example'
}

# ---------------------------------------------------------------- 2. build
test_build() {
	echo "== docker compose build"
	ensure_network
	set_env
	compose build
	local img
	img=$(docker image inspect registry-web-ui:latest --format '{{.Os}}/{{.Architecture}}|{{.Config.User}}|{{json .Config.Healthcheck.Test}}')
	IFS='|' read -r platform user hc <<<"$img"
	check "image is linux/amd64 (got $platform)" test "$platform" = linux/amd64
	check "image runs as 65534 (got $user)" test "$user" = 65534:65534
	check "image HEALTHCHECK is /registry-web-ui healthcheck (got $hc)" test "$hc" = '["CMD","/registry-web-ui","healthcheck"]'
}

# ---------------------------------------------------------------- 3. e2e
test_e2e() {
	echo "== real start against registry:2"
	trap cleanup EXIT
	cleanup
	ensure_network
	set_env
	TMP=$(mktemp -d)

	# registry:2 no longer ships htpasswd: take it from httpd.
	docker run --rm --entrypoint htpasswd httpd:2-alpine -Bbn "$REG_USER" "$REG_PASS" >"$TMP/htpasswd"
	chmod 0644 "$TMP/htpasswd"
	docker run -d --name "$REG_NAME" --network "$NET" -p "127.0.0.1:$REG_PORT:5000" \
		-e REGISTRY_AUTH=htpasswd -e REGISTRY_AUTH_HTPASSWD_REALM=Registry \
		-e REGISTRY_AUTH_HTPASSWD_PATH=/auth/htpasswd -e REGISTRY_STORAGE_DELETE_ENABLED=true \
		-v "$TMP/htpasswd:/auth/htpasswd:ro" registry:2 >/dev/null
	for _ in $(seq 30); do
		[[ $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$REG_PORT/v2/") == 401 ]] && break
		sleep 1
	done

	# Two tags with different digests, so deleting one must leave the other.
	local reg=127.0.0.1:$REG_PORT repo=e2e/busybox
	docker pull -q busybox:1.37 >/dev/null
	printf 'FROM busybox:1.37\nLABEL e2e=keep\n' | docker build -q -t "$reg/$repo:keep" - >/dev/null
	printf 'FROM busybox:1.37\nLABEL e2e=drop\n' | docker build -q -t "$reg/$repo:drop" - >/dev/null
	echo "$REG_PASS" | docker login -u "$REG_USER" --password-stdin "$reg" >/dev/null 2>&1
	docker push -q "$reg/$repo:keep" >/dev/null
	docker push -q "$reg/$repo:drop" >/dev/null
	docker logout "$reg" >/dev/null

	if compose up -d --wait --wait-timeout 120; then pass "container registry-web-ui is healthy"; else
		fail "container registry-web-ui is healthy"
		docker logs registry-web-ui || true
		return
	fi

	local base=http://127.0.0.1:$HOST_PORT auth=(-u "$UI_USER:$UI_PASS") code body
	code=$(curl -s -o /dev/null -w '%{http_code}' "$base/healthz")
	check "/healthz returns 200 without auth (got $code)" test "$code" = 200

	code=$(curl -s -o /dev/null -w '%{http_code}' "$base/")
	check "/ returns 401 without credentials (got $code)" test "$code" = 401
	check "/ asks for Basic auth" bash -c "curl -sI '$base/' | grep -qi '^www-authenticate: Basic'"
	code=$(curl -s -o /dev/null -w '%{http_code}' -u "$UI_USER:wrong" "$base/")
	check "/ returns 401 with a wrong password (got $code)" test "$code" = 401
	code=$(curl -s -o /dev/null -w '%{http_code}' "${auth[@]}" "$base/")
	check "/ returns 200 with credentials (got $code)" test "$code" = 200

	body=$(curl -s "${auth[@]}" "$base/api/repositories")
	check "repository list shows $repo ($body)" jqin --arg r "$repo" '.repositories | index($r) != null' <<<"$body"
	body=$(curl -s "${auth[@]}" "$base/api/tags?repo=$repo")
	check "tags keep and drop are listed ($body)" jqin '(.tags | index("keep")) != null and (.tags | index("drop")) != null' <<<"$body"

	body=$(curl -s -w '\n%{http_code}' -X DELETE -H 'X-Requested-With: registry-web-ui' "${auth[@]}" "$base/api/manifest?repo=$repo&ref=drop")
	check "DELETE tag drop returns 200 ($body)" test "$(tail -n1 <<<"$body")" = 200
	body=$(curl -s "${auth[@]}" "$base/api/tags?repo=$repo")
	check "tag drop is gone and keep remains ($body)" jqin '((.tags // []) | index("drop")) == null and (.tags | index("keep")) != null' <<<"$body"
}

case $STAGE in
config) test_config ;;
build) test_build ;;
e2e) test_e2e ;;
all)
	test_config
	test_build
	test_e2e
	;;
*)
	echo "usage: $0 [config|build|e2e|all]" >&2
	exit 2
	;;
esac

if ((fails)); then
	echo "$fails check(s) failed" >&2
	exit 1
fi
echo "all checks passed"
