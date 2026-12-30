// Executed only in the separately installed test probe.
if (request.op === 'editorApi') {
  return {
    app:vscode.env.appName,version:vscode.version,
    electron:process.versions.electron, node:process.versions.node,
    tempIsolated:require('node:os').tmpdir().toLowerCase().startsWith(root.toLowerCase()),
    roamingIsolated:process.env.APPDATA.toLowerCase().startsWith(root.toLowerCase()),
    localIsolated:process.env.LOCALAPPDATA.toLowerCase().startsWith(root.toLowerCase()),
    fsProvider:typeof vscode.workspace.registerFileSystemProvider === 'function',
    terminalProvider:typeof vscode.window.createTerminal === 'function',
    secretStorage:typeof context.secrets.store === 'function',
    mcpDefinition:typeof vscode.McpStdioServerDefinition === 'function',
    cursorMcpRegister:typeof vscode.cursor?.mcp?.registerServer === 'function',
    cursorMcpUnregister:typeof vscode.cursor?.mcp?.unregisterServer === 'function'
  };
}
