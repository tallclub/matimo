# @matimo/spreadsheet

Read and write local `.xlsx` workbooks with Matimo. No credentials and no network.

## Tools

| Tool                      | What it does                                                                                         | Risk   |
| ------------------------- | ---------------------------------------------------------------------------------------------------- | ------ |
| `spreadsheet_list_sheets` | Sheet names and how many rows and columns each uses                                                  | low    |
| `spreadsheet_read_range`  | Cell values from a sheet or range, 200 rows by default and 5000 at most                              | low    |
| `spreadsheet_write_range` | Write cells from a start cell, creating the workbook or sheet when missing                           | medium |
| `spreadsheet_append_rows` | Add rows after the last row that holds data                                                          | medium |
| `spreadsheet_format`      | Number formats, fonts, colours, widths, frozen rows, filters, merges, highlighting rules, drop-downs | medium |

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
- Formulas are calculated: about 150 Excel functions, checked against real Excel. Reading gives each formula's value in `computed`; writing also reports `formulaErrors`. A formula that cannot be evaluated is listed in `notCalculated` with the reason, never guessed. Macros are never run. When a formula holds two different errors at once, the error code shown can differ from Excel's.
- A value that starts with `=` is refused unless `allowFormulas` is set. A leading single quote (`'=...`) stores it as plain text, which is the right choice for anything that came from outside.
- Cells given as text become numbers or booleans when they are plain (`"12"`, `"-2.5"`, `"TRUE"`). Text with leading zeros (`"00123"`) or more than 15 digits stays text. Set `parseValues: false` to keep everything as text.
- When a sheet has a heading row, `spreadsheet_append_rows` needs `columns`, the heading of each value, and places the values under their headings. `columns: []` appends by position.
- Error messages say why and what to do next, such as the sheet names that do exist.
- Dates are returned as ISO text, such as `2026-01-02T00:00:00`.
- Only the cells written are changed inside the file. Charts, images, formatting, validation, comments and tables are kept, and a table takes in rows appended right under it. Results are stored with the formulas, so other programs read current values, and Excel recalculates when it opens the file.
- ISO dates and times given as text are stored as real dates (`parseValues`).
- A formula Excel could not open, a rename of a table heading, and a write into part of an array formula are refused before anything changes.
- Calls on the same file run one after another, so parallel calls from an agent cannot lose each other's rows. A file changed by another program in the meantime is not saved over.
- A write reports what it replaced (`overwritten`), and a formula that would read itself is refused.
- `spreadsheet_format` checks the whole request before changing anything, and never changes values.

## License

MIT
