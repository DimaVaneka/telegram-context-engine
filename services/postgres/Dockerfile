FROM postgres:17-alpine
ARG PGVECTOR_VERSION=0.8.7
RUN apk add --no-cache --virtual .vector-build build-base wget \
 && wget -qO /tmp/vector.tar.gz "https://github.com/pgvector/pgvector/archive/refs/tags/v${PGVECTOR_VERSION}.tar.gz" \
 && tar -xzf /tmp/vector.tar.gz -C /tmp \
 && cd "/tmp/pgvector-${PGVECTOR_VERSION}" \
 && make with_llvm=no OPTFLAGS="" \
 && make with_llvm=no install \
 && rm -rf /tmp/pgvector-* /tmp/vector.tar.gz \
 && apk del .vector-build
