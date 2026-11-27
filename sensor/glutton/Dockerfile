# Glutton (https://github.com/mushorg/glutton, MIT): catch-all TCP/UDP honeypot.
#
# Upstream publishes no image and its Spicy dependency has no Linux ARM64 binary,
# so both are compiled here. The build is long (Spicy is a C++ compiler toolchain)
# and needs several GB of RAM: build it on a desktop machine, not on the Pi
# (see README, "Raspberry Pi").

ARG UBUNTU=24.04
ARG GO_VERSION=1.26

# --- Spicy: parser toolchain + runtime libraries, installed under /opt/spicy ---
FROM ubuntu:${UBUNTU} AS spicy
ARG SPICY_VERSION=1.16.0
ARG BUILD_JOBS=4
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl clang-17 cmake ninja-build flex libfl-dev bison zlib1g-dev python3 git \
    && rm -rf /var/lib/apt/lists/*
# Optional: extra certificate authorities for the build only (corporate TLS inspection
# such as Zscaler). Drop PEM files named *.crt in glutton/extra-ca/. Never copied to the runtime image.
COPY extra-ca/ /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
WORKDIR /src
RUN curl -fsSL "https://github.com/zeek/spicy/releases/download/v${SPICY_VERSION}/spicy.tar.gz" \
        | tar xz --strip-components=1
RUN CC=clang-17 CXX=clang++-17 ./configure --generator=Ninja --prefix=/opt/spicy --build-type=Release \
    && ninja -C build -j"${BUILD_JOBS}" install

# --- Glutton ---
FROM golang:${GO_VERSION} AS go

FROM ubuntu:${UBUNTU} AS build
# Pinned so the image is reproducible; bump deliberately.
ARG GLUTTON_REF=3ecfbca410ab785d91e34b8b0d6f8a837e97d840
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates git make clang-17 zlib1g-dev libc6-dev iptables \
    && rm -rf /var/lib/apt/lists/*
COPY extra-ca/ /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
COPY --from=go /usr/local/go /usr/local/go
COPY --from=spicy /opt/spicy /opt/spicy
ENV PATH=/usr/local/go/bin:/opt/spicy/bin:$PATH
WORKDIR /opt/glutton
RUN git init -q . && git remote add origin https://github.com/mushorg/glutton.git \
    && git fetch -q --depth 1 origin "${GLUTTON_REF}" && git checkout -q FETCH_HEAD
RUN go mod download
RUN make spicy && make build

# --- Runtime ---
FROM ubuntu:${UBUNTU}
RUN apt-get update && apt-get install -y --no-install-recommends iptables zlib1g ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=spicy /opt/spicy/lib /opt/spicy/lib
WORKDIR /opt/glutton
COPY --from=build /opt/glutton/bin/server bin/server
COPY --from=build /opt/glutton/config config
COPY --from=build /opt/glutton/rules rules
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
