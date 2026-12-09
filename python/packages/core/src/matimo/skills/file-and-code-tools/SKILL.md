---
name: file-and-code-tools
description: "Work with files and commands: find, read, create and change files, edit notebooks, and run short or long commands. Learn which tool fits each job and how to avoid damaging a file."
metadata:
  category: "Files and Code"
  difficulty: "beginner"
  apply-to: "find_files search read write edit notebook_edit execute execute_start execute_output execute_stop"
---

# Files and Code: Which Tool to Use

## Choosing a Tool

| You want to | Use |
| --- | --- |
| Find files by name | `find_files` |
| Find text inside files | `search` |
| See a file | `read` |
| Create a file, or replace all of it | `write` |
| Change part of a file | `edit` |
| Change a Jupyter notebook cell | `notebook_edit` |
| Run a command that finishes | `execute` |
| Run a server, watcher or long job | `execute_start`, `execute_output`, `execute_stop` |

Most of these need a human approval. If a call is refused, do not retry it a different way; say what you wanted to do.

## Finding Files

`find_files` and `search` match paths the same way. A pattern without a slash, such as `*.py`, matches at any depth. `node_modules`, `.git` and names that start with a dot are skipped unless the pattern names them. `find_files` returns paths relative to the directory you gave.

## Writing and Editing

- Read a file before you change it.
- `write` refuses to replace an existing file unless `overwrite` is true. To change part of a file, use `edit` instead of rewriting it.
- Prefer `edit` with operation `replace_text`: it needs no line numbers. `oldText` must match exactly, including indentation, and occur once. If it is not unique, include more of the surrounding lines, or set `replaceAll` only when you mean every occurrence.
- Line operations (`insert`, `replace`, `delete`, `append`) need `startLine`. Line numbers move after each edit, so read again before the next one.
- `edit` saves `<file>.backup` first unless `backup` is false.

## Notebooks

Read the `.ipynb` file to see its cells, then call `notebook_edit`. `cellIndex` counts from 0. A replaced or inserted code cell has no outputs: the tool changes the file and runs nothing.

## Long Running Commands

1. `execute_start` returns a `processId` at once. Commands run without a shell, so pipes, `&&` and redirection do not work. Quote a program path that contains spaces, or put only the full path in `command` and the arguments in `args`.
2. `execute_output` returns what the process has printed and whether it is still running. Pass the returned `next` as `since` to get only new output. A server may need a moment before it prints anything.
3. `execute_stop` ends it and anything it started. Stop what you start.

A process is stopped after `timeout` milliseconds (10 minutes unless you ask for up to 1 hour). Only the agent that started it can read or stop it.
