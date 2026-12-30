# Editor settings

Search Settings for SFTP. These booleans are editor settings, separate from `.vscode/sftp.json`. Defaults apply in a fresh profile. Use the User scope for private choices. For ordinary preferences an effective workspace override can take priority according to the editor. Existing project permissions, file mode and secret values are controlled by [Project Access](project-access.md).

| Setting | Default | Effect when enabled |
|---|---|---|
| `sftp.externalMcp.enable` | `false` | User opt-in lets separate local clients discover this trusted window. Workspace opt-in alone has no effect. Disabling closes the external exchange immediately. See [MCP](mcp.md#external-client). |
| `sftp.printDebugLog` | `false` | Request extra SFTP Output diagnostics after reload. Review any log before sharing. |
| `sftp.debug` | `false` | Compatibility alias for extra logging. Reload after changing it. |
| `sftp.downloadWhenOpenInRemoteExplorer` | `false` | For a Local connection, download for local editing when opening a file in Remote Explorer. Remote working copies use their own save behavior. |
| `sftp.suppressPlaintextPasswordWarning` | `false` | Suppress the plaintext configuration warning. Credentials in the file and plain FTP traffic remain exposed. |
| `sftp.notifications.showSuccess` | `true` | Show a single successful manual transfer summary. Automatic successes remain quiet. Errors and conflicts remain visible. |

For a private profile where you want manual successes only in Activity, merge these keys into your existing User settings.

```json
{"sftp.notifications.showSuccess":false,"sftp.externalMcp.enable":false}
```

Keep Workspace Trust enabled. If the editor cannot confirm a trusted workspace, project operations remain blocked. An editor or client can separately request permission to start a tool.
