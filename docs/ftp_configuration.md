# FTP and experimental FTPS configuration

Begin with the [plain FTP example](recipes.md#ftp-and-ftps) on a controlled loopback network. Plain FTP exposes credentials and contents to the network. For TLS review [explicit, control and implicit settings](options.md#ftp-and-experimental-ftps) and [certificate requirements](connection-settings.md#settings-that-need-attention).

A Local FTP connection can be Manual or Automatic. A terminal is optional. Configure [separate SSH](connection-settings.md#choose-a-destination) if the host offers it. FTP and SSH credentials are independent. Remote editing requires SFTP. Test a listing and a real disposable transfer. A successful login cannot prove data-channel protection, write access or support for replacing an existing file.
