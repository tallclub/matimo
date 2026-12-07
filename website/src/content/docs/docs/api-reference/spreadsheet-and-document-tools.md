---
title: Spreadsheet and document tools
description: Read and write xlsx workbooks, create documents and charts, and read slides.
---

Two provider packages that work on local files. They need no credentials and make no network calls. The tools have the same names, parameters and results in TypeScript and Python.

| Package | Install (TypeScript) | Install (Python) |
| --- | --- | --- |
| Spreadsheets | `npm install @matimo/spreadsheet` | `pip install matimo-spreadsheet` |
| Documents and charts | `npm install @matimo/documents` | `pip install matimo-documents` |

## Tools

| Tool | What it does | Approval |
| --- | --- | --- |
| `spreadsheet_list_sheets` | Sheet names and the rows and columns each uses | yes |
| `spreadsheet_read_range` | Cell values from a sheet or range | yes |
| `spreadsheet_write_range` | Write cells from a start cell, creating the workbook or sheet when missing | yes |
| `spreadsheet_append_rows` | Add rows after the last row that holds data | yes |
| `document_create` | A `.docx` or `.pdf` from Markdown | yes |
| `document_replace_text` | Replace exact text in a `.docx`, keeping its formatting | yes |
| `presentation_extract` | Text and speaker notes of each slide in a `.pptx` | yes |
| `chart_create` | A bar, line, pie or scatter chart saved as `.svg` | yes |

Reading text from `.pdf` and `.docx` files is already covered by the core tool `extract_from_file`.

## Limits that apply to all of them

- Local files only. Paths are checked against `MATIMO_FILE_ROOTS`.
- Files that are read may be 10 MB at most, and 100 MB once unpacked.
- Every tool asks for approval, reading included.

## Spreadsheets

Only `.xlsx`.

```typescript
await matimo.execute('spreadsheet_write_range', {
  filePath: './sales.xlsx',
  values: [
    ['Item', 'Qty'],
    ['Pen', '12'],
  ],
});
const { rows } = await matimo.execute('spreadsheet_read_range', { filePath: './sales.xlsx' });
```

- `values` and `rows` are lists of rows, each a list of cells.
- Plain numbers and `true`/`false` given as text are stored as numbers and booleans. Text with leading zeros (`00123`) or more than 15 digits stays text. Set `parseValues: false` to keep everything as text.
- A value that starts with `=` is refused unless `allowFormulas` is set, so outside data cannot become a formula by accident.
- Formulas are read and written as text. Nothing is calculated and macros never run.
- `spreadsheet_read_range` returns 200 rows by default and 5000 at most (`maxRows`).
- **Saving rewrites the whole file.** Charts, images, macros and some formatting in an existing workbook may be lost. Work on a copy of any workbook that matters.
- The TypeScript package depends on `exceljs`, whose own dependencies `npm audit` reports with moderate warnings.

## Documents

```python
await matimo.execute("document_create", {"filePath": "./report.docx", "markdown": "# Sales\n\n- Up"})
await matimo.execute(
    "document_replace_text",
    {"filePath": "./report.docx", "oldText": "Up", "newText": "Up 4%", "outputPath": "./v2.docx"},
)
slides = await matimo.execute("presentation_extract", {"filePath": "./deck.pptx"})
```

- `document_create` takes headings, paragraphs, bold, italic, code, lists up to three levels, tables and quotes. Images are not fetched; their description appears as text.
- **PDF output covers Latin characters only**, because it uses the standard PDF fonts. Other scripts are refused with a clear error. `.docx` takes any language.
- Existing files are not replaced unless `overwrite` is set.
- `document_replace_text` needs `oldText` to occur once, or `replaceAll`. A match cannot cross a paragraph, tab or line break, and the new text takes the formatting of the first character replaced. Without `outputPath` it changes the file you name.
- `presentation_extract` stops at 200,000 characters and sets `truncated`.

## Charts

```typescript
await matimo.execute('chart_create', {
  filePath: './sales.svg',
  chartType: 'bar', // bar | line | pie | scatter
  labels: ['Jan', 'Feb', 'Mar'],
  series: [[12, 3, 7]], // one list per series
});
```

- Output is SVG, and the two SDKs write the same bytes for the same input.
- Up to 8 series of 500 points. Pie charts take one series of 24 slices at most.
- Scatter charts need numbers as labels, written as text.

## Not included

Creating presentations and PNG charts are not part of these packages.

## Examples

Direct, decorator and LangChain examples are in `typescript/examples/tools/` (`spreadsheet/`, `documents/`). Direct, decorator, LangChain and CrewAI examples are in `python/examples/`.
