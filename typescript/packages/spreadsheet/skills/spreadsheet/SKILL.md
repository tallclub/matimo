---
name: spreadsheet
description: How to read and change local .xlsx workbooks with Matimo's spreadsheet tools without losing data, and how to make them presentable.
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
- Only the cells you write change. Charts, images, formatting, tables and other sheets are kept.
- A table directly above appended rows takes them in. A table's column headings cannot be renamed.
- `overwritten` lists what a write replaced. If it names something you did not mean to replace, write it back and move your cells.
- Calls on one file run one after another, but their order is not yours to choose. To add rows and a total, use one `spreadsheet_append_rows` call with the total as the last row: for a sheet with `totalRows` 4, `[["Clip", 5], ["Total", "=SUM(B2:B5)"]]` puts Clip in row 5 and the total in row 6.

## Numbers and Text

Numbers and `true` or `false` in any case are stored as numbers and booleans. ISO dates (`2026-01-31`, `2026-01-31 14:30`) and times (`14:30:00`) are stored as real dates, so Excel can sort and calculate with them. Codes with leading zeros stay text without any option. Pass `parseValues: false` only to keep every value as text, for example for phone numbers.

## Formulas

- A value that starts with `=` is refused unless `allowFormulas` is set.
- Set `allowFormulas` only for formulas you composed yourself.
- For text that came from a user, a web page, an email or a file, never set it. Put a single quote in front (`'=...`) and the value is stored as plain text. Reading returns such text with the quote.
- Formulas are calculated by these tools, so you can check your work at once. After writing, look at `computed` (the values of your formulas) and `formulaErrors` (cells that now show `#DIV/0!`, `#REF!`, `#N/A` and so on, on any sheet). If an error is not what you meant, fix it before telling the user the work is done.
- A formula cell reads as its formula text, and `computed` holds its value.
- `notCalculated` lists formulas these tools do not evaluate, with the reason (for example `INDIRECT`, `OFFSET`, table references like `Table1[Qty]`, or a result that spills into several cells). They are stored correctly and Excel calculates them. Never guess their value: say it is not known here, or use a formula that is calculated.
- Prefer `SUMIFS`, `COUNTIFS` and `SUMPRODUCT` over array formulas.
- Calculate with formulas rather than writing totals you worked out yourself, so the workbook stays right when the data changes.
- A formula that would read itself is refused and nothing is written. Count the rows: the total goes one row under the last row it adds.
- If a formula is refused or shows an error, fix the formula. Do not replace it with a number you added up yourself.

## Making It Presentable

Write the data and formulas first, then make one `spreadsheet_format` call with everything:

```json
{
  "filePath": "sales.xlsx",
  "styles": [
    { "range": "1:1", "bold": true, "fontColor": "#FFFFFF", "fillColor": "#1F4E78" },
    { "range": "D2:E", "numberFormat": "number" },
    { "range": "6:6", "bold": true, "border": "top" }
  ],
  "columnWidths": { "A:E": "auto" },
  "freeze": "A2",
  "filter": "A1:E5",
  "highlights": [{ "range": "C2:C5", "when": "lessThan", "value": 5 }],
  "validations": [{ "range": "F2:F", "type": "list", "values": ["Open", "Done"] }]
}
```

- `freeze: "A2"` keeps the first row in view.
- End `filter` at the last data row. Excel stretches it over rows that touch the data, so leave an empty row before a total if people will sort.
- A new column needs its heading written with `spreadsheet_write_range` first: formatting never adds values.
- `B2:B` means from B2 down. In a formula Excel has no such range: write `B2:B100` or `B:B`.
- Prefer `highlights` to colouring cells by hand: they stay right when values change.
- If one setting is wrong, nothing is changed. Fix what the message names and send the whole call again.
- Read `warnings` in the result.

## Reading Other Files

For `.csv` and other text use `read`. For `.docx` and `.pdf` use `extract_from_file`.

## Errors

Each message says why and what to do next. The common ones:

| Message starts with                  | What to do                                      |
| ------------------------------------ | ----------------------------------------------- |
| Sheet not found                      | Use one of the sheet names in the message       |
| Say which columns the values are for | Repeat with `columns` set to the headings       |
| Formulas are not allowed             | Your formula: `allowFormulas`. Other text: `'=` |
| Invalid formula                      | Fix the formula as the message says             |
| Cell is a table heading              | Leave the heading as it is                      |
| Cell is part of an array formula     | Write outside the block named in the message    |
| Circular reference                   | Move the formula, or narrow the range it reads  |
| Invalid formatting                   | Fix the setting the message names               |
| The workbook changed while edited    | Read it again, then retry                       |
| Cell is part of a merged range       | Write to the first cell named in the message    |
| Could not save the workbook          | Ask the user to close the file in Excel         |
