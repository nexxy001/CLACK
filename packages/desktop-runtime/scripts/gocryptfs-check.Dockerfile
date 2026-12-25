# Runs GocryptfsStorage against the real gocryptfs binary, so the Linux-only
# encryption path can be checked from Windows. SYS_ADMIN here stands in for the
# host; desktops never get it.
FROM node:24-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends gocryptfs fuse3 procps python3 util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && echo user_allow_other >> /etc/fuse.conf \
 && echo '{"type":"module"}' > /package.json
COPY src /src
COPY scripts/gocryptfs-check.ts /scripts/
CMD ["node", "/scripts/gocryptfs-check.ts"]
