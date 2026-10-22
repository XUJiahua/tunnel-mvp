FROM node:24-alpine AS frontend
WORKDIR /src/web
RUN corepack enable
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN pnpm run build

FROM golang:1.27.2-alpine AS backend
WORKDIR /src
RUN apk add --no-cache python3
COPY go.mod go.sum ./
COPY third_party/remotedialer/ third_party/remotedialer/
RUN go mod download
COPY scripts/agent-artifacts.py scripts/agent-artifacts.py
COPY cmd/ cmd/
COPY internal/ internal/
COPY --from=frontend /src/web/out/ internal/web/dist/
ARG VERSION=dev
ARG COMMIT=none
ARG BUILD_DATE=unknown
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-X main.version=${VERSION} -X main.commit=${COMMIT} -X main.date=${BUILD_DATE}" -o /tunnel ./cmd/tunnel

RUN python3 scripts/agent-artifacts.py build --directory /agent-downloads --binary /tunnel --version "${VERSION}" --ldflags "-X main.version=${VERSION} -X main.commit=${COMMIT} -X main.date=${BUILD_DATE}"

FROM alpine:3.23
RUN apk add --no-cache ca-certificates && addgroup -S tunnel && adduser -S -G tunnel tunnel && mkdir -p /var/lib/tunnel && chown tunnel:tunnel /var/lib/tunnel
WORKDIR /app
COPY --from=backend /tunnel /app/tunnel
COPY --from=backend /agent-downloads/ /app/agent-downloads/
COPY docs/licenses/ /usr/share/licenses/tunnel/
COPY docs/third-party-dependencies.md /usr/share/licenses/tunnel/DEPENDENCIES.md
USER tunnel
EXPOSE 8080
ENTRYPOINT ["/app/tunnel"]
