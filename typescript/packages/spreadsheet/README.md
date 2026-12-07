# @matimo/spreadsheet

Read and write local `.xlsx` workbooks with Matimo. No credentials and no network.

## Tools

| Tool                      | What it does                                                               | Risk   |
| ------------------------- | -------------------------------------------------------------------------- | ------ |
| `spreadsheet_list_sheets` | Sheet names and how many rows and columns each uses                        | low    |
| `spreadsheet_read_range`  | Cell values from a sheet or range, 200 rows by default and 5000 at most    | low    |
| `spreadsheet_write_range` | Write cells from a start cell, creating the workbook or sheet when missing | medium |
| `spreadsheet_append_rows` | Add rows after the last row that holds data                                | medium |

## Install

```bash
npm install @matimo/core @matimo/spreadsheet
```

## Use

```typescript
import { MatimoInstance } from '@matimo/core';

const matimo = await MatimoInstance.init({ autoDiscover: true, onApproval });
await matimo.execute('spreadsheet_write_range', {
  filePath: './sales.xlsx',
  values: [
    ['Item', 'Qty'],
    ['Pen', 12],
  ],
});
const { rows } = await matimo.execute('spreadsheet_read_range', { filePath: './sales.xlsx' });
```

This package uses `exceljs`, whose own dependencies `npm audit` reports with moderate warnings.

## How it behaves

- Only local `.xlsx` files, 10 MB at most (100 MB unpacked). Paths follow `MATIMO_FILE_ROOTS`.
- Every tool asks for approval, reading included.
- Formulas are read and written as text. Nothing is calculated, and macros are never run. `computed` holds the value Excel last stored for each formula cell, if there is one.
- A value that starts with `=` is refused unless `allowFormulas` is set. A leading single quote (`'=...`) stores it as plain text, which is the right choice for anything that came from outside.
- Cells given as text become numbers or booleans when they are plain (`"12"`, `"-2.5"`, `"TRUE"`). Text with leading zeros (`"00123"`) or more than 15 digits stays text. Set `parseValues: false` to keep everything as text.
- When a sheet has a heading row, `spreadsheet_append_rows` needs `columns`, the heading of each value, and places the values under their headings. `columns: []` appends by position.
- Error messages say why and what to do next, such as the sheet names that do exist.
- Dates are returned as ISO text, such as `2026-01-02T00:00:00`.
- **Saving rewrites the whole file.** Charts, images, macros and some formatting in an existing workbook may be lost. Work on a copy of any workbook that matters.

## License

MIT
