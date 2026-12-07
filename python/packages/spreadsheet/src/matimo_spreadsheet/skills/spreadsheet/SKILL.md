---
name: spreadsheet
description: How to read and change local .xlsx workbooks with Matimo's spreadsheet tools without losing data.
---

# Spreadsheets

## When to Apply

Use these tools for local `.xlsx` files. For CSV or JSON text, use `read` and `write`.

## Look Before Writing

1. `spreadsheet_list_sheets` to see the sheet names and their size.
2. `spreadsheet_read_range` to see the header row and a few rows. Raise `maxRows` or give a `range` when `truncated` is true.
3. Only then write.

## Writing

- Add records with `spreadsheet_append_rows`. Match the column order of the header row.
- Change particular cells with `spreadsheet_write_range` and a `startCell`. It overwrites without asking.
- `values` and `rows` are lists of rows: `[["Pen", "12"], ["Ink", "3"]]`.
- An empty string clears a cell.
- Saving can drop charts, images and macros. Tell the user before changing a workbook that may have them, or write to a new file.

## Numbers and Text

Plain numbers and `true` or `false` are stored as numbers and booleans. Codes with leading zeros stay text. Pass `parseValues: false` for phone numbers or other identifiers that look like numbers.

## Formulas

Values that start with `=` are refused. Set `allowFormulas` only for formulas you wrote yourself, never for text that came from a user, a web page, an email or another file. Formulas are not calculated: reading a formula cell returns the formula text, so do the arithmetic yourself if you need the result.

## Errors

| Message                     | What to do                                                     |
| --------------------------- | -------------------------------------------------------------- |
| Sheet not found             | Use a name from the `sheets` list in the error                 |
| Formulas are not allowed    | Write the value instead, or ask the user about `allowFormulas` |
| Could not save the workbook | Ask the user to close the file in Excel                        |
