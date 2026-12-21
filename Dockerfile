FROM docker.io/library/rust:1-slim-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends libsqlite3-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY src ./src
RUN set -e; mkdir /bin-out; for crate in r5-sealed-api team-runtime-host sqlite-manual-dispatch; do \
      cargo build --locked --release --target-dir /build --manifest-path src/prototypes/$crate/Cargo.toml; \
      cp /build/release/teamharness-$crate /bin-out/; \
    done

FROM docker.io/library/node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates libsqlite3-0 tini file jq && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /bin-out/ ./bin/
COPY src ./src
COPY scripts/evaluate-logs.mjs ./scripts/
RUN chmod -R a+rX,go-w src scripts bin && chmod a+r package.json
USER node
RUN node scripts/evaluate-logs.mjs --check
ENTRYPOINT ["/usr/bin/tini","-g","--","node","/app/scripts/evaluate-logs.mjs"]
