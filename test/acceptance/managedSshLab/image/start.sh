#!/bin/bash
set -euo pipefail
umask 077
export LANG=C.UTF-8
chmod 0700 /root
chpasswd < /root/fixtures/passwd
install -m 0600 /root/fixtures/host /run/host
install -m 0600 /root/fixtures/hop /run/hop
install -o lab -g lab -m 0700 -d /home/lab/.ssh
install -o lab -g lab -m 0600 /root/fixtures/authorized_keys /home/lab/.ssh/authorized_keys
install -o lab -g lab -m 0644 /root/fixtures/ca.pem /home/lab/ca.pem
if command -v mysql >/dev/null; then
  install -o lab -g lab -m 0600 /root/fixtures/cli.cnf /home/lab/.test-reader.cnf
fi
for site in public stage4 dev prod remote local bench; do
  install -o lab -g lab -m 0700 -d /home/lab/$site /home/lab/$site/private
  install -o lab -g lab -m 0750 -d /home/lab/$site/public
  echo '<?php echo "demo";' > /home/lab/$site/public/index.php
  chown lab:lab /home/lab/$site/public/index.php
  chmod 0640 /home/lab/$site/public/index.php
done
# A fixture program, owned by root, records only the invocation count. It
# never persists arguments, program output, environment or connection data.
cat > /opt/ssa-audit <<'EOF'
#!/bin/bash
set -euo pipefail
umask 077
[[ "$1" =~ ^[a-f0-9]{32}$ ]] || exit 2
printf 'accepted\n' >> "/home/lab/bench/private/$1.events"
shift
exec /usr/bin/printf '%s %d' "$@"
EOF
chmod 0755 /opt/ssa-audit
cat > /run/gate <<'EOF'
#!/bin/bash
case "$1" in
  command) test -n "$SSH_ORIGINAL_COMMAND" || exit 116
    exec /bin/bash -c "$SSH_ORIGINAL_COMMAND" ;;
  shell) test -z "$SSH_ORIGINAL_COMMAND" || exit 117
    exec /bin/bash -il ;;
esac
EOF
chmod 0755 /run/gate
for port in 2222 2223 2224 2225 2226 2227 2228 2229 2230; do
  key=host sessions=12 forward=local shell='' tty=yes sftp='Subsystem sftp internal-sftp'
  case "$port" in
    2223) key=hop sessions=0 sftp='';;
    2224) sessions=1;;
    2225) forward=no;;
    2226) sftp='';;
    2227) forward=no tty=no shell='ForceCommand internal-sftp';;
    2228) tty=no sftp='' shell='ForceCommand /run/gate command';;
    2229) sftp='' shell='ForceCommand /run/gate shell';;
    2230) sftp='Subsystem sftp internal-sftp -d /home/lab/remote/public';;
  esac
  cat >/run/ssh-$port <<EOF
Port $port
AddressFamily inet
HostKey /run/$key
PidFile /run/sshd-$port.pid
MaxSessions $sessions
PermitRootLogin no
AllowUsers lab
PasswordAuthentication yes
KbdInteractiveAuthentication no
PermitTTY $tty
AllowTcpForwarding $forward
AllowAgentForwarding no
PermitTunnel no
X11Forwarding no
UsePAM no
PrintMotd no
LogLevel ERROR
$sftp
$shell
EOF
  /usr/sbin/sshd -t -f /run/ssh-$port
  /usr/sbin/sshd -D -e -f /run/ssh-$port &
done
wait -n
