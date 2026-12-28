# syntax=docker/dockerfile:1

FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS build
ARG VERSION=
ARG REVISION=
WORKDIR /src
COPY . .
# Only what the relay is built from; no dependency's install script runs in the build.
RUN bun install --frozen-lockfile --production --ignore-scripts --filter @omp-mesh/relay
RUN OMP_MESH_VERSION="${VERSION}" OMP_MESH_REVISION="${REVISION}" bun run build:relay
# The data directory, copied into the image owned by the nonroot user. The relay's own directory is
# one level below the mount point: it keeps its directory at mode 0700, which only the owner may
# set, and the root of a mounted volume belongs to root (Kubernetes' fsGroup changes its group only).
RUN mkdir -p /out/data/relay

# glibc and nothing else: no shell, no package manager.
FROM gcr.io/distroless/base-nossl-debian13:nonroot@sha256:a6d287ece9070d33e24682f426e24c95f3ee30ca5a5ffc0826d6be87aba0441b
ARG VERSION=dev
ARG REVISION=
LABEL org.opencontainers.image.title="omp-mesh-relay" \
      org.opencontainers.image.description="The omp-mesh relay and its admin console" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
COPY --from=build /src/dist/omp-mesh-relay /usr/local/bin/omp-mesh-relay
COPY --from=build --chown=65532:65532 /out/data /data
# Every command finds the running relay without --dir, `docker exec` and `kubectl exec` included.
ENV OMP_MESH_RELAY_DIR=/data/relay
USER 65532:65532
EXPOSE 7440
# No HEALTHCHECK: the image has nothing to call with; the orchestrator asks GET /healthz.
ENTRYPOINT ["/usr/local/bin/omp-mesh-relay"]
CMD ["--help"]
