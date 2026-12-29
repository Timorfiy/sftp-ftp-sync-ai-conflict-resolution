FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS nocli
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    openssh-server php-cli openssl vim-tiny less procps ca-certificates \
    && rm -f /etc/ssh/ssh_host_* && useradd --create-home --shell /bin/bash lab \
    && mkdir -p /run/sshd && chmod 755 /run/sshd
CMD ["/bin/bash","/root/fixtures/start.sh"]

FROM nocli AS ssh
RUN DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends mariadb-client

FROM nocli AS relay
RUN DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends socat
USER lab
