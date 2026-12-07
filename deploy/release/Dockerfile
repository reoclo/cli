FROM golang:1.23.5@sha256:e213430692e5c31aba27473cdc84cfff2896d0c097e984bef67b6a44c75a8181 AS go

FROM oven/bun:1.4.2-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl jq ca-certificates git python3 build-essential \
 && rm -rf /var/lib/apt/lists/*
COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH
WORKDIR /src
COPY . .
CMD ["bash", "deploy/release/publish.sh"]
