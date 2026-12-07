---
name: spreadsheet
description: How to read and change local .xlsx workbooks with Matimo's spreadsheet tools without losing data.
---

# Spreadsheets

## When to Apply

Use these tools for local `.xlsx` files. For CSV or JSON text, use `read` and `write`.

## Look Before Writing

1. `spreadsheet_list_sheets` gives the sheet names, their size and each first row (`header`).
2. `spreadsheet_read_range` shows the data. When `truncated` is true, call again with `range` set to `nextRange`. For the end of a long sheet ask for its last rows, such as `1180:1201`.
3. Only then write. Write only data you were given or have read.

## Writing

- Add records with `spreadsheet_append_rows`. When the sheet has headings, pass `columns` with the heading of each value; values are placed under their headings.
- Change particular cells with `spreadsheet_write_range` and a `startCell`. It overwrites without asking. A `sheet` that does not exist is added (`sheetCreated`).
- `values` and `rows` are lists of rows: `[["Pen", "12"], ["Ink", "3"]]`.
- An empty string or `null` clears a cell.
- In a merged range, write to its first cell only.
- Saving can drop charts, images and macros. Tell the user before changing a workbook that may have them, or write to a new file.

## Numbers and Text

Numbers and `true` or `false` in any case are stored as numbers and booleans. Codes with leading zeros stay text without any option. Pass `parseValues: false` only to keep every value as text, for example for phone numbers.

## Formulas

- A value that starts with `=` is refused unless `allowFormulas` is set.
- Set `allowFormulas` only for formulas you composed yourself.
- For text that came from a user, a web page, an email or a file, never set it. Put a single quote in front (`'=...`) and the value is stored as plain text. Reading returns such text with the quote.
- Nothing is calculated here. A formula cell reads as its formula text, and `computed` holds the value Excel last stored for it. A formula written by these tools has no stored value until Excel opens and saves the file.

## Reading Other Files

For `.csv` and other text use `read`. For `.docx` and `.pdf` use `extract_from_file`.

## Errors

Each message says why and what to do next. The common ones:

| Message starts with                  | What to do                                      |
| ------------------------------------ | ----------------------------------------------- |
| Sheet not found                      | Use one of the sheet names in the message       |
| Say which columns the values are for | Repeat with `columns` set to the headings       |
| Formulas are not allowed             | Your formula: `allowFormulas`. Other text: `'=` |
| Cell is part of a merged range       | Write to the first cell named in the message    |
| Could not save the workbook          | Ask the user to close the file in Excel         |
