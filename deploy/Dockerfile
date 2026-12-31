# One image for the host and the runner; neither has runtime dependencies.
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
WORKDIR /srv
COPY packages/host packages/host
COPY packages/runner packages/runner
RUN apk upgrade --no-cache
RUN mkdir /data /db /run/21id && chown bun:bun /data /db /run/21id && chmod 700 /data /db /run/21id
ENV NODE_ENV=production
USER bun
CMD ["bun", "packages/host/src/main.ts"]
