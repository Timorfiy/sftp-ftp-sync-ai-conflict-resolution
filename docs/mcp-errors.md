# MCP errors and next actions

A code may appear as an operation error, an item status, a capability reason or a warning. A warning is not evidence that a transfer failed. Check terminal state, subject outcome and Activity. File items may also use `targetExists`, `notFound`, `alreadyMoved`, `not_sent`, `blocked`, `cancelled` or `unknown`. A lost reply never authorizes another mutation. See [the tool reference](mcp-tools.md), [troubleshooting](troubleshooting.md) and [recovery](recovery.md).

## Setup and connection

| Code | What to do |
|---|---|
| `workspace_required`, `wrong_workspace`, `workspace_unavailable` | Reopen the requested root in the trusted editor. Discover its current bucket. |
| `ambiguous_workspace` | For tools accepting `workspace`, pass the exact bucket from `conflicts_workspaces`. `get_configuration_schema` and `validate_configuration` have no such argument. With different windows, [restart the external client](mcp.md#external-client) with `--workspace` and the absolute folder path, or use that window's built-in client. Close duplicate windows for the same folder. |
| `editor_required`, `editor_unavailable`, `unavailable` | Start the supported editor and open its intended project. Check registration and trust. |
| `workspace_untrusted` | Review Workspace Trust yourself. Require both the trust feature and a trusted folder. |
| `protocol_mismatch`, `exchange_lost` | Restart the editor and MCP registration. A lost exchange cannot resume the preceding session. |
| `ipc_permissions` | Check ownership and private permissions of the selected editor data directory. Never share keys or substitute a descriptor. |
| `topic_not_found`, `documentation_missing` | Read the help index or reinstall a complete matching VSIX. |
| `unknown_section`, `unknown_tool`, `invalid_request`, `invalid_type`, `invalid_limit` | Use tools/list and the selected configuration schema. Remove unsupported fields and correct ranges. |
| `configuration.invalid`, `profile_missing`, `binding_unavailable` | Correct the selected configuration or profile in the editor. Do not fall back to another service. |
| `connection_required`, `wrong_connection` | Choose an exact connection ID from the selected workspace. |
| `target_changed`, `target_required`, `credential_target_unknown` | Review the current host, route, profile and credentials. Confirm the intended destination again. |
| `manual_required`, `disconnected`, `session_required` | The owner must explicitly connect the selected service. Wait for sign-in to complete. |
| `automation_paused`, `switch_pending` | Finish or cancel the profile decision. Inspect any dropped file events before publishing manually. |
| `root_unavailable`, `network.unreachable`, `authentication.rejected`, `authentication_required` | Check the host, network, root and authentication method at the editor prompts. |
| `host_key_unknown`, `host_key_rejected`, `host-key.rejected` | Independently verify the proposed server key. A person must decide in the editor. |
| `host_key_invalid`, `host_key_changed`, `host_key_conflict` | Stop. Ask the host administrator to verify the change. Never blindly replace a saved host key. |
| `host_key_store_invalid`, `host_key_store_unavailable`, `secret_storage_failed` | Review editor Secret Storage and private state before signing in again. |
| `state_invalid`, `state_unavailable`, `state_limit` | Private records are missing, invalid, full or unwritable. Restore a verified copy, free space or review completed Activity. |
| `clipboard_unavailable` | Copy the displayed non-secret address yourself after checking the active tunnel. |

## Rights and job ownership

| Code | What to do |
|---|---|
| `ai_disabled`, `ai_policy_required`, `grant_required` | Review AI access in the editor. A Manual grant requires a live connection. |
| `session_revoked` | Stop using previous IDs, pages and approvals. Check the effect in Activity and discover the target again. |
| `user_required` | A person controls this resource. No MCP call can authorize itself. |
| `file_access_denied`, `read_required`, `permission_denied` | Check permitted directories and exact file actions separately from server privileges. A denial is not absence. |
| `approval_busy`, `busy` | Finish or cancel an existing operation on that connection. Another site can work independently. |
| `approval_expired`, `approval_rejected` | The decision timed out or the owner declined. No consent carries over. Check any open transaction separately. |
| `cancelled` | This action stopped. Review already completed items and the result of the original job. |
| `not_owned`, `wrong_operation` | Use the same exchange, service, job ID and corresponding wait tool. Another chat can share an exchange only if its client multiplexes it. |
| `request_id_required`, `request_mismatch`, `duplicate` | Use a fresh UUID for a new action. Keep the original contents and ID only when recovering an unanswered first call in the same live context. |
| `request_limit` | The receipt budget is full. Review Activity and outstanding work before deliberately starting a new session. |
| `result_expired`, `cursor_expired` | The payload or continuation is unavailable. Restart a read at its first page if authorized. Never repeat a change to obtain its output. |
| `cursor_limit`, `snapshot_limit`, `file_handle_limit` | Release pending views or let their cursors expire. Use smaller queries and close unused streams. |
| `invalid_offset`, `page_too_small` | Use the returned nextOffset in bytes and a page large enough for a full character. |
| `message_too_large`, `edit_too_large` | Reduce the serialized request, scope or edit. Never truncate a command, SQL statement or replacement to force it through. |
| `secret_input`, `protected_content` | Use editor credential prompts. A protected value cannot be sent in a tool argument or returned as ordinary text. |
| `operation_failed`, `outcome_unknown`, `verification_required` | Inspect the exact request and current effect. Verify independently before considering new work. |
| `delivery_interrupted` | Check [Activity History](recovery.md#activity-history) for the acknowledged items. Verify the affected files, command effects or database rows before marking delivery reviewed. |
| `transaction_interrupted` | The connection closed between statements without a confirmed transaction outcome. Verify prior changes in a new authorized session. |

## Files and recovery

Local file items and conflicts can explain a decision in `reason`. A stale conflict can include more than one comma-separated `staleReason`. Refresh the conflict and read both sides at the current revision before making a new decision.

| Reason | Next step |
|---|---|
| `remote-changed` | The server version differs from the baseline or captured copy. Compare the latest bytes with your work. |
| `timestamp-unavailable` | The server supplied no usable modification time. Check the captured content before deciding. |
| `remote-recreated` | A previously removed name is occupied again. Check the new file before moving or deleting anything. |
| `baseline-missing` | There is no reliable earlier version for comparison. Establish which file belongs at this path. |
| `local-changed` | The saved candidate changed during review. Read it again and check its hash. |
| `remote-missing` | The server file disappeared during review. Check for a move or deletion before deciding whether to create a file. |

| Code | What to do |
|---|---|
| `remote_workspace_required`, `local_files_disabled`, `local_conflict_flow_disabled` | Use the operation for the selected file mode. Remote edits need server-relative paths and live revisions. |
| `protected_path`, `unsafe_path`, `outside_root`, `symbolic_component` | Choose an allowed literal path below the selected root with no symbolic components. |
| `invalid_path`, `invalid_destination`, `invalid_source`, `invalid_rename`, `overlapping_paths` | Check source and destination spelling, batch duplicates and parent overlap. Use move for a different directory. |
| `not_found`, `target_missing`, `not_file`, `not_directory`, `unsupported_file`, `unsupported_type` | Check actual file type, profile and visibility. Do not infer absence from an incomplete listing. |
| `target_exists`, `conflict`, `stale`, `stale_revision` | Another version or name is present. Read both sides and compare. Never force a stale operation. |
| `expected_revisions_required` | Supply exactly one current revision for each Remote source, including a preview. |
| `invalid_edit`, `ambiguous_edit`, `overlapping_edits` | Use one nonempty, unique, non-overlapping original fragment per edit. Start over from the original text. |
| `dirty_buffer`, `dirty_local_buffer`, `dirty_remote_buffer`, `local_changed` | The owner must protect, save, publish or discard outstanding edits before another writer can proceed. |
| `candidate_required`, `already_resolved`, `terminal_conflict`, `terminal_or_resolving` | Refresh the conflict. Only a current acknowledged or submitted candidate can be uploaded. |
| `invalid_record`, `snapshot_unavailable`, `recovery_unavailable` | Keep available copies. Inspect the live file and recover with the owner. |
| `binary_content`, `binary_unsupported`, `invalid_content`, `file_too_large` | Use a manual byte transfer or a bounded range. Do not construct an edit from binary or partial data. |
| `encoding_changed`, `encoding_unsupported`, `encoding_unrepresentable`, `line_endings_changed` | Check the actual source encoding and line endings. Protect input. Correct unsupported characters before saving. |
| `partial_read`, `range_unverified`, `independent_range` | The page is not a verified whole-file snapshot. Do not assemble an editable version from independent ranges. |
| `page_limit`, `byte_limit`, `file_limit`, `time_limit`, `omitted_entries` | The search stopped at a budget or skipped unsupported entries. Follow the returned cursor when available. |
| `path_busy`, `parent_missing` | Finish the competing operation or request creation of the necessary parent folders with permission. |
| `source_changed` | Refresh the source folder. Sync could not establish that the source disappeared, so check both sides before deleting anything. |
| `private_stage_required`, `safe_commit_unknown`, `safe_commit_unsupported`, `replacement_changed` | Confirm a usable private staging location and review the available method. Keep the existing file. Never fall back after an error. |
| `attributes_unsupported` | The required mode or ownership could not be preserved. Consult the hosting administrator. |
| `backup_unavailable`, `backup_verification_failed`, `backup_protected` | Check the correct profile, private folder, space and original digest. Do not release an unresolved copy. |
| `backup.overwrite-failed`, `backup_history_failed`, `backup_cleanup_pending`, `staging_cleanup_pending` | Check the actual file and retained copies. Verify older or temporary entries before cleanup. A warning can accompany a confirmed change. |
| `cache_invalid`, `cache_error`, `storage_full`, `local_unavailable`, `local_close_failed`, `write_failed` | Protect the editor buffer. Check disk space, file handles and private storage permissions. |
| `batch_incomplete`, `file_operation_failed`, `transfer_failed`, `verification_failed` | Inspect each item. Check both names after moves and published bytes after failed verification. |
| `activity_write_failed`, `refresh_required`, `follow_up_failed` | Preserve the live result. Repair storage, refresh the tree or review the post-transfer hook without resending the transfer. |

## Commands, forwarding and MySQL

| Code | What to do |
|---|---|
| `ssh_disabled`, `ssh_unavailable`, `ssh_disconnected`, `ssh_timeout` | Check the SSH profile, command policy and transport. A working file service alone does not grant SSH execution. |
| `ssh_channel_unavailable`, `sftp_unavailable`, `sftp_channel_closed` | Finish a busy operation or ask the host about MaxSessions, SFTP, exec and forwarding. |
| `action_unverified`, `action_changed`, `invalid_action`, `invalid_parameters`, `log_not_configured` | Refresh ssh_actions. The owner must review changed programs or select the log and allowed arguments. |
| `working_directory_unverified` | Confirm the correct SFTP and shell mapping before linting a file. |
| `command_unavailable`, `command_failed`, `command_signal` | Review the exit code, signal, available stdout and stderr. Do not install a missing program without authorization. |
| `command_timeout`, `command_unknown` | The server process may continue. Verify any effect separately before a new action. |
| `output_limit`, `output_unavailable` | Check ssh_wait, stream, offsets and truncation. An empty stream is different from an unavailable result. |
| `invalid_tunnel`, `port_in_use`, `tunnel_running`, `tunnel_unavailable`, `tunnel_closed` | Choose a fixed destination and a free loopback port. Stop an existing tunnel before editing its description. Refresh the actual bound address. |
| `db_disabled`, `db_credentials_required` | The owner can review the alias, policy and password through Manage Database Connections. |
| `db_authentication_failed`, `db_connection_failed`, `db_test_failed` | Check the saved account, schema privileges and server in the editor. Request a separate database test. |
| `db_transport_unavailable` | An SSH TCP forward is unavailable. A separately authorized server CLI is an independent choice. No automatic fallback. |
| `db_ca_unavailable`, `db_tls_required`, `db_tls_name_required`, `db_tls_failed` | Check the local CA file and the certificate DNS name of the actual database. Do not disable identity checks. |
| `read_only`, `read_only_unverified` | Use a dedicated SELECT-only account with verified direct grants and no activatable roles or EXECUTE. Ask the administrator to confirm the effective authority. |
| `unsafe_integer`, `db_parameters_unsupported`, `db_prepare_failed`, `db_syntax` | Pass exact large values as strings and use supported placeholders in a single statement. Check preparation before execution. |
| `local_infile_disabled` | The driver will not open local files requested by a database server. Use a separate approved data workflow. |
| `db_query_rejected`, `db_deadlock`, `db_lock_timeout` | Inspect the server error category and transactionState. Only an explicitly active transaction can continue. |
| `db_session_limit` | Finish an open transaction or wait for an available database session. |
| `transaction_unavailable` | The old ID cannot resume this transaction. Verify earlier effects in an independent session before starting new work. |
| `db_connection_lost`, `db_timeout`, `db_outcome_unknown`, `db_result_incomplete`, `commit_unknown` | No automatic replay. Verify effects through a fresh authorized session. Closing a stream is not confirmed rollback. |
| `db_packet_limit`, `db_metadata_limit` | The input packet or metadata exceeded limits. Confirm the outcome and select smaller columns or ranges. |
| `result_limit`, `row_limit`, `field_limit`, `column_limit`, `binary_limit` | The result contains omitted values or rows. Check truncated and cursor. Narrow subsequent reads without rerunning a mutation. |
