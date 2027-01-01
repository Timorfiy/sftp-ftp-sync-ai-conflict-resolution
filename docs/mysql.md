# MySQL connections and personal SSH tunnels

Choose the project and profile in **SFTP: Project Access**. Confirm the environment and SSH destination. If the file connection uses FTP, first [configure a separate SSH server](connection-settings.md#optional-ssh-fields).

| Goal | Start in the editor | What must be available |
|---|---|---|
| Work in a remote shell | **SFTP: Open SSH in Terminal** | A permitted shell and a MySQL client on the server |
| Use DBeaver or another local database client | **SFTP: Start SSH Tunnel** | SSH TCP forwarding and your own client credentials |
| Let agents work with the database | **SFTP: Manage Database Connections** | SSH TCP forwarding, an adapter connection and explicit AI access |

The three paths are independent. An agent's SSH command policy can separately allow a server-side database client. Restrict the SSH account and its access to application credentials if database isolation matters.

## Configure the built-in adapter

1. Run **SFTP: Manage Database Connections** and choose **New Database Connection**.
2. Enter an alias you can share with agents, for example `Catalog DEV`. Give the TCP destination as seen by the SSH server, the port, the initial schema and the MySQL username. A hostname that works only on your computer may be unreachable from SSH.
3. For a database on another machine, use a DNS name matching the server certificate. Verification is automatic for a non-loopback DNS name. There is no separate TLS picker on that path. TLS verifies that name and the issuing CA. For a private CA enter the absolute local path to its PEM certificate. Leave it empty to use the driver's default trusted CAs. Relative paths and workspace substitutions are unsupported. A numeric IP cannot replace the DNS name for verified TLS.
4. For a server-local database you can select **SSH to Loopback**. This option trusts the connection from the SSH host to its own loopback service without MySQL TLS. Use **Verify TLS** with a matching DNS name if you require certificate verification.
5. Enter the database password in the protected editor prompt. Choose the [adapter policy](#adapter-policies) and review the exact destination, user and permissions before **Save Database**.
6. Select the alias again and choose **Test Connection**, then **Test Database**. The test checks the SSH channel, MySQL sign-in and a simple read. Read Only also checks the server account's restrictions. Saving a description does not run the test.
7. For agent access, choose **SFTP: Manage AI Permissions**. If required, use **SFTP: Grant AI Access** for this session. The agent discovers allowed aliases and identifiers through `db_list`. It never needs a local listening port or an open terminal.
8. With a tested Read Only alias, ask the agent to run `SELECT DATABASE(), 1` through `db_query` without a transaction. Compare the first row with the expected schema and 1. A listing alone does not establish that the account can run a query.

Testing or starting a tunnel can offer **Connect SSH** when the selected connection is offline. Review that decision. A successful explicit sign-in can restore previously revoked On Connect access. Using an already connected personal channel does not lift a revocation.

To update an alias, select it under **SFTP: Manage Database Connections**. Choose **Edit Connection**, **Change Password**, **AI Access Policy** or **Delete Connection**. Updating a destination or its credentials creates a fresh database ID. Changing only the policy retains the ID. Existing adapter work can stop when its settings change. Deleting a connection removes the saved description and its stored password from this editor and leaves the server database untouched.

### Adapter policies

| Choice | Effect |
|---|---|
| **Disabled** | Default. No agent SQL through this adapter. Personal terminal and tunnel access remain independent. |
| **Read Only** | Use a dedicated account with direct `SELECT` grants. The adapter rejects role grants, including read-only roles, and `EXECUTE` privileges. If it cannot verify read isolation, it refuses the request. [See the account checks](mysql-driver.md). |
| **Ask Every Time** | Review each SQL statement and transaction action. Waiting, cancelling and reading additional pages do not repeat approval. A transaction can hold locks while you review the next step. |
| **Full Access** | Authorized agents can run arbitrary SQL without further extension approval, including multi-row updates and DDL on PROD. Changes may be irreversible. The default schema does not restrict every privilege granted to this account. |

The SSH Commands and MySQL policies have different scopes. Read Only in the adapter cannot prevent a shell with its own access to write credentials from making changes. Review all available MySQL roles, procedures and views before granting access.

### Private fields

These settings belong to the selected connection, profile and verified SSH route. Enter them in the editor. Project JSON cannot grant these permissions. No database or tunnel is configured by default. A fresh destination requires its own settings and credentials.

| Database field | Meaning |
|---|---|
| `databaseId`, `alias` | Extension-issued UUID and required display name. Agents see only permitted aliases and IDs. |
| `host`, `port` | Required server-side destination and TCP port 1–65535. Suggested values are `127.0.0.1` and `3306`. |
| `username`, `schema` | Required MySQL user and initial schema. They are separate from the SSH account. |
| `tls`, `caPath` | Boolean TLS choice and optional absolute CA path. Verification is required outside loopback. |
| `policy` | `disabled`, `readOnly`, `askEveryTime` or `fullAccess`. The current saved choice applies only to this database. |
| Password | A separate SecretStorage entry bound to the workspace, destination and database identity. It is never inserted into a shell command. |

Changing the SSH destination, credentials, schema or TLS identity invalidates the corresponding adapter context. After a change, discover the current connection and database IDs again. A statement executed inside an open transaction is not yet a confirmed commit. If a COMMIT reply is lost, inspect the actual data before taking any further action. Even a verified row does not establish that application caches, indexes or events have been updated.

See [MySQL driver behavior](mysql-driver.md) for precise limits, transaction states, result pages, cancellation and Read Only checks.

## DBeaver and other personal clients

Run **SFTP: Start SSH Tunnel** and choose **New Tunnel**. Enter a name, the server-side host and port, a loopback address and a local port. Choose **Start Once** for a temporary tunnel, **Save and Start** to keep its description, or **Save Description** for later. The confirmation shows both ends. You can edit or delete a saved description from the same command after stopping its listener.

| Tunnel field | Meaning |
|---|---|
| `id`, `name` | Extension-issued UUID and required name within this profile. |
| `host`, `port` | TCP destination as seen by SSH. Suggested values are `127.0.0.1` and `3306`. |
| `bind` | IPv4 loopback `127.0.0.1` by default. Explicitly choose `::1` for IPv6 loopback only. |
| `localPort` | `0` lets the operating system choose a free port. A requested port 1–65535 must be available. A busy port is never taken from another process. |

For example, the SSH host can reach MySQL at `127.0.0.1:3306`. If the extension reports `127.0.0.1:49371`, connect your client to host `127.0.0.1` and port `49371`. Use the reported port for this session. **Copy Address** copies only the listener address. Enter your own database credentials in the client. A listening local port alone does not confirm that forwarding or database sign-in will succeed.

Other processes on the same computer may use a loopback listener. Your database client may store credentials or results. SSH protects the route to the SSH host. For a database beyond that host, configure the external client to verify the database server's TLS identity, including the actual DNS name.

**SFTP: Stop SSH Tunnel** closes the selected listener, its accepted sockets and their SSH channels. Check any interrupted database request. It does not stop the built-in adapter. Revoking AI access leaves personal tunnels available. A full disconnect, SSH loss or a change of destination closes the relevant tunnels. A saved description never starts itself. See [SSH tunnels](ssh-tunnels.md).

## Terminal or Unix socket

When your hosting provider allows only a Unix socket, the TCP adapter and TCP tunnel cannot use that socket. Open a personal SSH terminal if the host offers one, run its installed MySQL client and authenticate at its prompt. For example, on a test server with the appropriate client and schema, run `mysql --user=reviewer --password catalog_test`, then `SELECT DATABASE();` and `exit`. Keep the actual password out of command history. A failed adapter test never starts a CLI or a direct connection from your computer.
