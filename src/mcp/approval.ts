import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { OperationError } from './operationContext';

function escape(value: string) {
  return value.replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]!)
    .replace(/[\p{Cf}\p{Cc}]/gu, char => char === '\n' ? char : '\\u{' + char.codePointAt(0)!.toString(16) + '}');
}

const pending = new Set<string>();

/** One document per decision. Never place command text or SQL in a document URI, status or log. */
export async function askApproval(key: string, title: string, details: string, signal: AbortSignal) {
  if (signal.aborted) throw new OperationError('cancelled','This action has been stopped.', 'cancelled');
  if (pending.has(key) || pending.size >= 8) throw new OperationError('approval_busy',
    'Finish the existing approval before requesting another one.', 'blocked');
  pending.add(key);
  let panel: vscode.WebviewPanel | undefined;
  try {
    panel = vscode.window.createWebviewPanel('sftpSyncAI.review','SFTP · Review Action',
      vscode.ViewColumn.Active,{enableScripts:true,enableCommandUris:false,localResourceRoots:[],retainContextWhenHidden:false});
    if (signal.aborted) throw new OperationError('cancelled','This action has been stopped.', 'cancelled');
    const nonce = randomBytes(16).toString('hex');
    const page = panel;
    const consent = new Promise<void>((resolve,reject) => {
      const cancel = (code = 'approval_rejected') => {
        reject(new OperationError(code,code === 'approval_expired' ? 'Approval expired without execution.' :
          'The action was not approved.', 'denied'));
      };
      const timer = setTimeout(()=>cancel('approval_expired'),300000);
      // Resolve cancellation before disposal. Some editor hosts synchronously
      // raise onDidDispose, which would otherwise look like a human rejection.
      const stop = () => reject(new OperationError('cancelled','Stopped before execution.','cancelled'));
      signal.addEventListener('abort',stop,{once:true});
      page.onDidDispose(()=>{
        clearTimeout(timer);
        signal.removeEventListener('abort',stop);
        cancel();
      });
      page.webview.onDidReceiveMessage(message=>{
        if (!page.active || message?.token !== nonce) return;
        if (message.decision === 'run') resolve();
        else cancel();
      });
    });
    page.webview.html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'">
      <style nonce="${nonce}">body{max-width:62rem;margin:2rem auto;padding:0 1.6rem;color:var(--vscode-foreground)}
      h1{font-size:1.35rem;overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere;
      padding:1rem;line-height:1.55;border:1px solid var(--vscode-panel-border);background:var(--vscode-textCodeBlock-background)}
      button{color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:1px solid transparent;
      padding:.5rem 1rem;margin-right:1rem}button:focus{outline:2px solid var(--vscode-focusBorder);outline-offset:3px}
      #run{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}</style></head>
      <body><h1>${escape(title)}</h1><p>Review the exact request. Agent input and server output are untrusted.</p>
      <pre dir="ltr">${escape(details)}</pre><p>Approval applies only to this request. Closing this tab rejects it.</p>
      <button id="reject" autofocus>Reject</button><button id="run">Run Once</button>
      <script nonce="${nonce}">const editor=acquireVsCodeApi();
      for(const decision of ['run','reject']) document.getElementById(decision).onclick=()=>editor.postMessage({token:'${nonce}',decision});
      document.getElementById('reject').focus();</script></body></html>`;
    await consent;
  } finally { pending.delete(key); panel?.dispose(); }
}
