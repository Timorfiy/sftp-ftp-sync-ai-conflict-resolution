# SFTP configuration

Start with the strict-JSON [SFTP example](configuration.md#start-with-one-site). Authentication,
host-key behavior, SSH agent/key fields, hopping, and SFTP-specific defaults
are documented in [Configuration options](options.md#sftp).

Set `"networkInterface": "Ethernet"` to bind SFTP to a named IPv4 adapter, or use
**SFTP: Select Network Interface**. See [network interface selection](network-interface.md).
