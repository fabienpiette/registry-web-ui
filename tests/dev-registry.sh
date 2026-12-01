#!/usr/bin/env bash
# Local registry:2 seeded with sample images, to check the UI by eye.
#   tests/dev-registry.sh up     start it (no auth, delete enabled) and push the samples
#   tests/dev-registry.sh down   remove it
# Then: REGISTRY_URL=http://127.0.0.1:15000 go run .   → http://localhost:8080
set -euo pipefail

REG_PORT=${REG_PORT:-15000}
REG=127.0.0.1:$REG_PORT
NAME=rwu-dev-registry
BUILDER=rwu-dev
OCI=org.opencontainers.image

down() {
	docker rm -f "$NAME" >/dev/null 2>&1 || true
	docker buildx rm "$BUILDER" >/dev/null 2>&1 || true
}

# img <repo:tag> [LABEL k=v ...]: a tiny busybox image with its own layer, date and digest.
img() {
	local ref=$1
	shift
	{
		echo 'FROM busybox:1.37'
		echo "LABEL dev.sample=\"$ref\""
		echo "RUN echo '$ref' > /sample" # a real layer: gives the image its own creation date
		for l in "$@"; do echo "LABEL $l"; done
	} | docker build -q -t "$REG/$ref" - >/dev/null
	docker push -q "$REG/$ref" >/dev/null
}

up() {
	down
	docker run -d --name "$NAME" -p "$REG:5000" -e REGISTRY_STORAGE_DELETE_ENABLED=true registry:2 >/dev/null
	for _ in $(seq 30); do
		if curl -sf "http://$REG/v2/" >/dev/null; then break; fi
		sleep 1
	done
	docker pull -q busybox:1.37 >/dev/null

	# tools/registry-web-ui: several versions, latest = 1.4.0, OCI labels on 1.4.0.
	img tools/registry-web-ui:1.3.1
	img tools/registry-web-ui:1.3.2
	img tools/registry-web-ui:1.4.0 \
		"$OCI.title=\"Registry Web UI\"" \
		"$OCI.description=\"Lightweight web UI to manage a self-hosted Docker Registry.\"" \
		"$OCI.source=\"https://github.com/fabienpiette/registry-web-ui\"" \
		"$OCI.licenses=\"MIT\"" "$OCI.version=\"1.4.0\"" \
		"$OCI.revision=\"c0b31df3ae9ee844a65642f058e9a06a84be16d4\""
	docker tag "$REG/tools/registry-web-ui:1.4.0" "$REG/tools/registry-web-ui:latest"
	docker push -q "$REG/tools/registry-web-ui:latest" >/dev/null

	# tools/multiarch-demo: multi-arch, with hostile labels (must render as text).
	docker buildx create --name "$BUILDER" --driver docker-container --driver-opt network=host >/dev/null
	printf '%s\n' 'FROM --platform=$BUILDPLATFORM busybox:1.37' \
		"LABEL $OCI.source=\"javascript:alert(1)\"" \
		"LABEL $OCI.description=\"<b>bold</b> <img src=x onerror=alert(1)>\"" |
		docker buildx build -q --builder "$BUILDER" --platform linux/amd64,linux/arm64 \
			--output "type=image,name=$REG/tools/multiarch-demo:1.0,push=true,registry.insecure=true" - >/dev/null

	# apps/sample-app: 15 tags, no OCI labels; the date order follows the build order.
	for i in $(seq 1 15); do
		img "apps/sample-app:0.$i"
		sleep 1 # distinct creation dates, in tag order
	done

	# a/b/deep: three-level name.
	img a/b/deep:1

	# busybox: a repository left with 0 tags.
	img busybox:gone
	local digest
	digest=$(curl -sfI -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
		"http://$REG/v2/busybox/manifests/gone" | tr -d '\r' | awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}')
	curl -sf -X DELETE "http://$REG/v2/busybox/manifests/$digest" >/dev/null

	echo "registry ready: http://$REG"
	echo "REGISTRY_URL=http://$REG go run ."
}

case ${1:-} in
up) up ;;
down) down ;;
*)
	echo "usage: $0 up|down" >&2
	exit 2
	;;
esac
