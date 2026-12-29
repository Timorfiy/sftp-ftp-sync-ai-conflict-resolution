# Personal SSH tunnels

Use a tunnel to connect a local TCP client such as DBeaver to one service reachable from the selected SSH server. You can use this feature with AI access and the built-in MySQL adapter disabled.

## Connect DBeaver

1. In **SFTP: Project Access**, check the connection, profile and environment. For FTP projects, [configure SSH separately](connection-settings.md#optional-ssh-fields).
2. Choose **SFTP: Start SSH Tunnel** → **New Tunnel**. Enter a recognizable name. If MySQL listens on the SSH server itself, set the destination host to `127.0.0.1` and port to `3306`. For a separate database host, enter its name as resolved by the SSH server.
3. Keep the local listener at `127.0.0.1` and choose port `0` for automatic assignment. Review both ends and choose **Start Once**. If prompted to **Connect SSH**, check the server identity and the project's On Connect policy before signing in.
4. Choose **Copy Address**. If it shows `127.0.0.1:49371`, use host `127.0.0.1` and port `49371` in a regular MySQL TCP connection in DBeaver. Leave the client's own SSH tunnel off. Enter the schema and your database credentials in the client. The copied address contains no password.
5. Check the TLS settings below. Connect and run `SELECT DATABASE(), CONNECTION_ID()` to confirm the schema and identify your session.

To keep a description, choose **Save and Start** or **Save Description**. Start it manually from **SFTP: Start SSH Tunnel** each time. Stop an active tunnel before editing its description. A new automatic port can differ after restarting. Check **Copy Tunnel Address** in **SFTP: Project Access** for the current address and client count. See [private tunnel fields](mysql.md#dbeaver-and-other-personal-clients).

## Protect both ends

The listener is restricted to this computer. Explicitly choosing IPv6 binds only `::1`. For an address like `[::1]:49371`, enter `::1` in the host field and `49371` in the port field. Other processes on this computer can also reach the listener. Keep database authentication enabled and close the tunnel when finished. Review how your client stores passwords, query history and results.

SSH protects traffic up to the SSH server. For a database on another machine, configure your client to verify the database's TLS certificate against a trusted CA and the database server's DNS name. A loopback address may differ from that name. If your client cannot verify the correct server identity through a forwarded socket, use a client or configuration that can. Keep certificate verification enabled.

Each local client opens its own SSH channel to the fixed destination. There is no public listener, reverse forwarding or dynamic proxy. MCP has no tunnel controls. A separate shell with sufficient privileges can still perform network operations.

## Stop and troubleshoot

Choose **SFTP: Stop SSH Tunnel**, select the listener and confirm. This closes all its client connections, including an active query. A server may already have applied a change. Check the data in a new session before retrying anything. Other personal tunnels and the [built-in MySQL adapter](mysql-driver.md) use separate channels.

| What you see | Next step |
|---|---|
| Local port in use | Choose `0` or another free port. The prior listener stays in place. |
| Listener is visible but the client cannot connect | Check the current address and IP family. The SSH server opens a channel only when a client connects. Ask the administrator to confirm forwarding permission and reachability for the exact destination. |
| Eight clients are connected | Close unused client sessions. A client may open multiple connections for metadata and queries. The limit includes connections still opening. |
| AI access was revoked | Continue using the personal tunnel. Revocation does not disconnect DBeaver. |
| Profile changed, SSH dropped or the project disconnected | Recheck the target, start the tunnel manually and update the address in the client. No interrupted request is replayed by the extension. |
