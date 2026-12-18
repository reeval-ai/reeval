# Fills the pnpm store with acme's packages and reeval's, so a trial's installs link them instead
# of downloading them. Downloads took minutes a trial and one stalled request timed a setup out.
#   acme/pnpm-lock.yaml    the stripped acme's, which setup also installs from
#   reeval/pnpm-lock.yaml  a published reeval's; this checkout's newer packages are downloaded
ARG REEVAL_BASE
FROM ${REEVAL_BASE}

# The store must belong to the user trials run as.
USER reeval
COPY --chown=reeval:reeval acme /tmp/fetch/acme
COPY --chown=reeval:reeval reeval /tmp/fetch/reeval
RUN export HOME=/home/reeval \
  && cd /tmp/fetch/acme && pnpm fetch \
  && cd /tmp/fetch/reeval && pnpm fetch \
  && rm -rf /tmp/fetch
USER root
