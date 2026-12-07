---
title: File and code tools
description: Find, write and edit files, edit notebooks, and run commands in the background.
---

Core tools for working with files and commands. They have the same names, parameters and results in TypeScript and Python.

| Tool | What it does | Approval |
| --- | --- | --- |
| `find_files` | List files whose path matches a glob | yes |
| `search` | Find text inside files | yes |
| `read` | Read a file or a line range | yes |
| `write` | Create a file, or replace one with `overwrite` | yes |
| `edit` | Change lines, or exact text with `replace_text` | yes |
| `notebook_edit` | Replace, insert or delete a Jupyter notebook cell | yes |
| `execute` | Run a command and wait for it | yes |
| `execute_start` | Start a command in the background | yes |
| `execute_output` | Read a background command's output | no |
| `execute_stop` | Stop a background command | yes |

The risk classifier treats every function tool, these included, as `critical`. A policy that blocks or holds critical tools applies to all of them.

## write

Parameters: `filePath`, `content`, `overwrite` (default `false`), `encoding` (`utf8`, `utf16`, `ascii`, `latin1`).

Missing parent folders are created. An existing file is not replaced unless `overwrite` is `true`. Content is limited to 10 MB. Returns `filePath`, `bytesWritten` and `created`.

## edit with replace_text

```json
{ "filePath": "./src/config.ts", "operation": "replace_text", "oldText": "retries = 1", "newText": "retries = 3" }
```

`oldText` must occur exactly once, or `replaceAll` must be `true`. It is matched literally. Line endings are preserved, and `\n` in `oldText` also matches a file that uses Windows line endings. Files that are not UTF-8, or larger than 10 MB, are refused. `startLine` is needed only for the line operations.

## find_files

Parameters: `pattern`, `directory` (default `.`), `excludePatterns`, `maxResults` (default 100, at most 1000).

Matching follows the same rules as `search`: a pattern without a slash matches at any depth, and `node_modules`, `.git` and dotfiles are skipped unless the pattern names them. Returns `files` (relative paths with forward slashes, sorted), `totalMatches` and `truncated`.

## notebook_edit

Parameters: `filePath`, `operation` (`replace`, `insert`, `delete`), `cellIndex` (from 0), `cellType` (`code`, `markdown`, `raw`), `source`.

A replaced or inserted code cell has no outputs, and nothing is run. Notebooks need format 4 or later.

## Background commands

`execute_start` takes `command`, `args`, `cwd` and `timeout`, and returns a `processId`. The command runs without a shell, with the same character checks as `execute`.

`execute_output` takes `processId` and `since`. It returns `running`, `exitCode`, `stdout`, `stderr` and `next`; pass `next` as `since` to get only new output. One call returns up to 100,000 characters (`more` says there is more), and 1,000,000 characters are kept per process (`truncated` says older output was dropped).

`execute_stop` ends the process and the processes it started.

Limits and lifetime:

- Only the Matimo instance that started a process can read or stop it. When the call has an `agentId`, only that agent can.
- At most 8 processes run at once per instance.
- A process is stopped after `timeout` milliseconds: 10 minutes by default, 1 hour at most.
- `close()` on the instance stops its processes, and so does a normal exit of your program.
- If your program is killed outright, a background process can outlive it. On Windows, a process that has already exited may leave its own children running.

```typescript
const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval });
// ...
await matimo.close();
```

```python
matimo = await Matimo.init(auto_discover=True, on_approval=on_approval)
# ...
await matimo.close()
```

A program path with spaces can be quoted in `command`. In `execute` and `execute_start` you can also give the full path alone in `command`, unquoted, with the arguments in `args`. This works the same on Windows and Linux.

On Windows, `.bat` and `.cmd` files cannot be run without a shell, so `npm` and similar launchers do not start this way. Run the program itself, such as `node`.

## File roots

Set `MATIMO_FILE_ROOTS` to confine the file tools to chosen folders. It also applies to the `cwd` of `execute_start`. It does not limit what a command can do once it runs.

## Examples

All use a temporary folder.

| Pattern | TypeScript (`typescript/examples/tools/file-tools/`) | Python (`python/examples/`) | Needs |
| --- | --- | --- | --- |
| Direct calls | `file-tools-factory.ts` | `native/file_tools/file_tools_factory.py` | nothing |
| `@tool` decorator | `file-tools-decorator.ts` | `native/file_tools/file_tools_decorator.py` | nothing |
| LangChain agent | `file-tools-langchain.ts` | `langchain/file_tools/file_tools_langchain_agent.py` | `OPENAI_API_KEY` |
| CrewAI agent | none | `crewai/file_tools/file_tools_crewai.py` | `OPENAI_API_KEY` |

A [Colab notebook](https://colab.research.google.com/github/tallclub/matimo/blob/main/docs/notebooks/07_file_and_code_tools.ipynb) walks through the tools in Python without an API key.
