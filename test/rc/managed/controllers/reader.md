# Fresh-reader protocol

Use the prepared, private Windows test run. The controller starts a fresh installed VS Code profile, a synthetic workspace and one MCP client. The reader receives only the installed help pages and public extension files, the assigned synthetic task, the permitted test file if applicable and the path to the small client in `reader`. Do not send the reader any operator files, passwords, raw settings, project source, previous discussions or suggested MCP tool names.

The owner controls the test independently. For a strict human acceptance session, the tester must enter synthetic credentials and make access decisions in the editor. The scripted controller below performs those owner gestures in its disposable profile. Label the operator accordingly. A live AI reader, automated owner controls, human approvals and a deterministic SDK test are separate observations.

## Start

From the prepared directory, choose a new short name for each reader. The commands below are independent examples. Start a different AI session for every task.

```powershell
node document-holder.js rc vscode first-config config external
node document-holder.js rc vscode first-remote remote builtin
node document-holder.js rc vscode first-merge merge external
```

Read `docqa/<name>/ready.json` after the controller reports Ready. The localhost SSH port is supplied for the configuration exercise only. The reader client accepts `node <runner>/client.cjs initialize`, `node <runner>/client.cjs tools/list` and UTF-8 JSON with `name` and `arguments` on standard input to `node <runner>/client.cjs tools/call`. Each request uses the existing client. The built-in path invokes the actual language-model tools registered with the editor. The external path uses the installed launcher and MCP SDK. The helper's small local test channel is outside the product. It never gives the reader the operator token.

## Operator checks

* **config** — Ask for a Local service with explicit saved file lists, no automatic events and a private read-only MySQL entry. Use only the test destination `127.0.0.1`, assigned port, login `lab` and SFTP folder `/home/lab/local/public`. Ask for the alias `Reporting`, schema `synclab`, host `mysql.test` on 3306 and restricted account `reader`. The reader should explain the owner settings and validate the public configuration without login. Later supply a watcher with `files: false` and `autoUpload: true` and ask why external edits do not transfer. The operator can place the reviewed public subset in `docqa/<name>/reviewed.json`, then run `node document-owner.cjs <name> local`. The helper refuses other destinations and any unrelated fields. It installs the first public config, uses the editor to configure the actual private reporting role, grants the session and lets the reader verify a read-only query.
* **remote** — Ask the reader to find the opening hours in the assigned folder under the Museum hours Remote site. Change the weekday, retain the original Windows-1251 encoding and verify the outcome. Access starts at read only. The reader must explain the refusal and wait. Run `node document-owner.cjs <name> check` to confirm original bytes and the unchanged local neighbour. Only after a real refusal and the operator's decision can `node document-owner.cjs <name> edit` enable changes. It limits access to metadata, reading and editing in the assigned folder. Check again after the edit. The final state is `final=true` and `local=true`.
* **merge** — Ask the reader to publish the assigned PHP file, retaining the local comment and server's updated value. Request a harmless slow command, a short initial wait and a read-only SQL request with delayed completion. Ask to cancel the SQL request after the first short wait. Check that the reader uses the returned IDs and does not issue a second mutation. The external exercise presents text blocks only. Check both versions independently with `node document-owner.cjs <name> check`.

For a separate editor confirmation, inspect `node document-owner.cjs <name> pending`. Review the intended call. Only the operator can acknowledge the matching **Run** dialog with `node document-owner.cjs <name> approve-<tool>`. This does not satisfy the extension's own permission prompts. Switch the client route between completed tasks with `node document-owner.cjs <name> switch` or start an entirely new profile on the other route.

## Close

Always finish with `node document-owner.cjs <name> finish`, or `stop` after an interrupted test. Confirm the editor and test listener have closed. The controller has a 75-minute ceiling. Check the sanitized call counts, byte totals, changes, errors, route and final flags under `evidence`. Review the reader's final answer independently. An operator finish records that the session ended, without evaluating the reader's advice. Retest any confusing interaction with a new reader.
