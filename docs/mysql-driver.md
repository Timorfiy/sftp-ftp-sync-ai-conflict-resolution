# MySQL adapter and result format

Use [Database Connections](mysql.md) to create a private database entry. The SSH identity, endpoint, user, password, selected schema, TLS policy and CA belong to that destination. A request can select only a database ID exposed by `db_list` and cannot override any of those fields. Choose **Test Connection**, then **Test Database** after signing in to SSH to test the database independently of AI access.

## Transport

The extension bundles **mysql2 3.27.0** (MIT). Its JavaScript driver supports a caller-provided stream, TLS identity checks, native parameter binding, incremental result events and an incoming packet ceiling before the row is parsed. The extension host supplies a dedicated SSH `direct-tcpip` channel. The adapter creates no local listener, requires no installed MySQL CLI, and has no direct TCP fallback. A denied forward or a Unix-socket-only database produces `db_transport_unavailable`. If authorized, a human can separately use the server CLI in an SSH terminal.

Use a DNS name in the database certificate and a trusted CA. TLS verifies that name on the database leg, separately from the SSH host key. A numeric IP with TLS is rejected because this driver's server-name verification cannot be established reliably for IP literals on a forwarded stream. An explicitly unencrypted database leg is allowed only for `localhost`, `127.0.0.1` or `::1` on the SSH server. That choice trusts processes and routing on that server. A personal tunnel and an external client's certificate settings are independent.

## Policy and statements

* Disabled stops adapter access. It does not stop a personal tunnel or an authorized shell.
* Read Only requires a dedicated account with direct SELECT grants. The adapter checks actual grants and activatable roles, refuses unverified or elevated accounts including EXECUTE and role grants, and sets server-side read-only transactions. Views can expose data the login cannot query directly. Review view definers and other server-side code with the database administrator. Use a separate SSH identity when isolation from arbitrary shell access matters.
* Ask Every Time requires one owner decision per statement or transaction action. An open transaction can hold locks during the next review. Waiting for the same operation or reading its pages does not repeat the approval.
* Full Access permits arbitrary single statements within the selected account's rights, including DDL and multi-row changes. The default schema does not limit those rights. Updates can affect triggers, views or nontransactional tables. A database acknowledgement does not verify application behavior, event delivery or cache invalidation.

Supply one SQL statement in `sql`. Use `?` for **values** and send an ordered `values` array of strings, finite numbers, booleans or null. Use exact strings for large integers and fixed-point quantities. A server preparation checks support and the parameter count before execution. Values are never interpolated into SQL. Identifier placeholders and unsupported prepared statements are rejected. Multi-statement execution and LOCAL INFILE are disabled.

## Transaction ownership

Each independent query starts a fresh session. There is no shared pool of modified sessions. Start a transaction with `db_transaction` and `action: "begin"`. Pass its `transactionId` to subsequent `db_query` calls and to a final `commit` or `rollback`. Use a new request ID for each step. A transaction belongs to one database, target, profile, access generation and live client exchange. Another exchange cannot continue it. Calls for the same transaction run in sequence.

Read `transactionState` after every step. Only `active` and a current ID authorize continuation. Use the new ID if SQL starts a different transaction, for example after `COMMIT AND CHAIN`. A successful statement inside a transaction has not necessarily committed. On an error, a refreshed server status determines whether continuation is possible. DDL can commit prior work even when the DDL itself fails. If `previousTransactionState` is `unknown` or `verifyPreviousChanges` is true, verify the earlier effects separately.

`active` describes the server response **at that step**. If the connection closes between two calls, the previous ID is unusable. Review the acknowledged statements in **Activity History** under **Check prior changes**. The count in `affectedRows` does not confirm a commit. After a confirmed `COMMIT AND CHAIN`, keep the earlier commit separate from the outcome of the new transaction, which can still be lost.

If an operation ID was returned, use `db_wait`. Only a lost initial MCP reply with no ID and no known outcome on the same live exchange qualifies for [same-request recovery](mcp.md#submit-once). If the database never acknowledges COMMIT, the adapter can report `commit_unknown`. If the database confirms COMMIT and delivery to the client then fails, [Activity History](recovery.md#activity-history) can show **Transaction committed** and **Review delivery** together. In either case check the affected rows in a separate session. Never resubmit COMMIT to discover its outcome.

An unanswered query or a lost client can require closing its session. Closing the channel does not confirm rollback. Sessions are not replayed after reconnect. The idle transaction budget is 10 minutes, server lock waits default to 15 seconds, and the execution limit is the profile's **Execution Limit** (120 seconds by default). At most eight database sessions per connection and 32 per window are allowed, including active transactions and tests. These limits release resources without expiring authorization.

The adapter follows the server's transaction status flags. For indirect execution inside a transaction, such as a stored procedure, it also compares session counters to detect an internal commit or rollback followed by another transaction. Where continuity cannot be established, use only a newly reported active ID. The adapter does not inspect application source code to infer transaction success.

## Pages of one execution

Each result page has a zero-based `resultSet`, ordered `columns`, positional `rows`, `rowCount` for this page and `truncated`. Duplicate column names remain distinct. Procedures may produce multiple row sets followed by a status page. When a cursor is present, use `db_wait` with that cursor and the original operation ID. A page read never reruns SQL. Change results include available counts and warnings, without SQL text or raw server diagnostics.

BIGINT and DECIMAL are exact strings identified by column type. SQL NULL is JSON null. Dates and times remain server strings with no JavaScript date conversion. New sessions use UTC for TIMESTAMP. DATETIME is a calendar value. A deliberate SQL session change can affect later values in the same transaction. Binary values up to 4 KiB are labeled with their byte length and hexadecimal representation. Larger binary values and text fields over 58 KiB in serialized form have omission markers. Known credentials have a redaction marker distinct from NULL.

A page contains at most 50 rows and stays below 64 KiB including continuation metadata. The adapter retains up to 2 MiB and 256 pages per statement, drains excess rows, and identifies truncation. An incoming packet over 2 MiB closes that database session before an oversized row is assembled. Procedures with more than 512 result sets or 8,192 cumulative columns also close the session to bound driver metadata. If no final acknowledgement was received, verify the state separately. The output budget never limits the number of rows a SQL statement may change.
