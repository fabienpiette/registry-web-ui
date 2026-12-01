# syntax=docker/dockerfile:1
# BuildKit sets the platform ARGs; the legacy builder leaves them empty, hence the
# ${VAR:-linux/amd64} fallbacks at use. Never give these ARGs a default value:
# a default overrides BuildKit's value (an arm64 build would silently ship amd64).
ARG BUILDPLATFORM
FROM --platform=${BUILDPLATFORM:-linux/amd64} golang:1.24-alpine AS build
ARG TARGETOS TARGETARCH VERSION=dev
WORKDIR /src
COPY go.mod ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-amd64} \
    go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/registry-web-ui .

FROM --platform=${BUILDPLATFORM:-linux/amd64} alpine:3.20 AS certs
RUN apk add --no-cache ca-certificates

FROM scratch
COPY --from=certs /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /out/registry-web-ui /registry-web-ui
USER 65534:65534
EXPOSE 8080
ENV LISTEN_ADDR=:8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD ["/registry-web-ui", "healthcheck"]
ENTRYPOINT ["/registry-web-ui"]
