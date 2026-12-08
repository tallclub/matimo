---
title: Spreadsheet and document tools
description: Read and write xlsx workbooks, create documents, presentations and charts, and read slides.
---

Two provider packages that work on local files. They need no credentials and make no network calls. The tools have the same names, parameters and results in TypeScript and Python.

| Package | Install (TypeScript) | Install (Python) |
| --- | --- | --- |
| Spreadsheets | `npm install @matimo/spreadsheet` | `pip install matimo-spreadsheet` |
| Documents, slides and charts | `npm install @matimo/documents` | `pip install matimo-documents` |

## Tools

| Tool | What it does | Approval |
| --- | --- | --- |
| `spreadsheet_list_sheets` | Sheet names, the size of each and its first row | yes |
| `spreadsheet_read_range` | Cell values from a sheet or range | yes |
| `spreadsheet_write_range` | Write cells from a start cell, creating the workbook or sheet when missing | yes |
| `spreadsheet_append_rows` | Add rows after the last row that holds data | yes |
| `spreadsheet_format` | Make a sheet presentable: formats, widths, frozen rows, filters, highlighting, drop-downs | yes |
| `document_create` | A `.docx` or `.pdf` from Markdown, with images | yes |
| `document_replace_text` | Replace exact text in a `.docx`, keeping its formatting | yes |
| `presentation_create` | A `.pptx` from a list of slides | yes |
| `presentation_extract` | Text and speaker notes of each slide in a `.pptx` | yes |
| `chart_create` | A bar, line, pie or scatter chart saved as `.png` or `.svg` | yes |

Reading text from `.pdf` and `.docx` files is already covered by the core tool `extract_from_file`.

## Limits that apply to all of them

- Local files only. Paths are checked against `MATIMO_FILE_ROOTS`.
- Files that are read may be 10 MB at most, and 100 MB once unpacked.
- Every tool asks for approval, reading included.

## Built for agents

- **Errors explain themselves.** The message carries the reason and the next step, so it reaches the model through any integration: the sheet names that exist, the text a document does contain, the shape `series` should have.
- **Cells take what models send.** Table cells accept text, numbers, booleans and `null`.
- **Long sheets page.** A cut-off read returns `totalRows` and `nextRange`.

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
- When a sheet has a heading row, `spreadsheet_append_rows` needs `columns`, the heading of each value, and places the values under their headings. `columns: []` appends by position.
- A value that starts with `=` is refused unless `allowFormulas` is set. A leading single quote (`'=...`) stores it as plain text, which is the right choice for anything that came from outside. Reading returns such text with the quote.
- Plain numbers aside, ISO dates (`2026-01-31`) and times (`14:30:00`) given as text are stored as real dates.

### Formulas

The tools calculate formulas themselves, so an agent can check its own work without Excel.

```typescript
const result = await matimo.execute('spreadsheet_write_range', {
  filePath: './sales.xlsx',
  startCell: 'C1',
  values: [['Total'], ['=B2*1.5'], ['=B2/0']],
  allowFormulas: true,
});
// result.computed      { C2: 18, C3: '#DIV/0!' }
// result.formulaErrors { C3: '#DIV/0!' }
```

- About 150 functions: maths and statistics, conditions (`SUMIFS`, `COUNTIFS`), lookups (`VLOOKUP`, `INDEX`, `MATCH`, `XLOOKUP`), logic, text, dates and basic finance. Results were checked against real Excel.
- A formula that cannot be evaluated (for example `INDIRECT`, `OFFSET`, `Table1[Qty]`, links to other files, or a result that spills) is listed in `notCalculated` with the reason. It is stored as written and Excel calculates it. Nothing is guessed.
- When a formula holds two different errors at once, the error code shown can differ from Excel's.
- Macros are never run.

### Formatting

`spreadsheet_format` does everything in one call, so an agent can finish a sheet without a person opening it.

```typescript
await matimo.execute('spreadsheet_format', {
  filePath: './sales.xlsx',
  styles: [
    { range: '1:1', bold: true, fontColor: '#FFFFFF', fillColor: '#1F4E78' },
    { range: 'D2:E', numberFormat: 'number' },
  ],
  columnWidths: { 'A:E': 'auto' },
  freeze: 'A2',
  filter: 'A1:E5',
  highlights: [{ range: 'C2:C5', when: 'lessThan', value: 5 }],
  validations: [{ range: 'F2:F', type: 'list', values: ['Open', 'Done'] }],
});
```

| Setting | What it takes |
|---|---|
| `styles` | Ranges with number format, font, colours, borders, alignment, wrapping |
| `columnWidths`, `rowHeights` | By column or span; `"auto"` fits the content |
| `freeze`, `filter` | A cell, a range, or `"none"` |
| `merge`, `unmerge` | Lists of ranges |
| `highlights`, `clearHighlights` | Comparisons, text, duplicates, top and bottom, formulas, colour scales, data bars |
| `validations` | Drop-down lists, number, date and length limits |

- The whole request is checked first. One wrong setting changes nothing, and the message names it.
- Values are never changed. Merging cells that would lose content is refused.
- TypeScript and Python write the same file content.

### What is kept

- `range` takes `A1:C20`, `B2`, `A:C`, `2:5` or `Sales!A1:B2`.
- `spreadsheet_read_range` returns 200 rows by default and 5000 at most (`maxRows`).
- Only the cells written are changed inside the file. Charts, images, formatting, validation, comments and tables are kept, and a table takes in rows appended right under it.
- A formula Excel could not open, a rename of a table heading, and a write into part of an array formula are refused before anything changes.
- Calls on the same file run one after another, so parallel calls from an agent cannot lose each other's rows. A file changed by another program in the meantime is not saved over.
- A write reports what it replaced (`overwritten`), and a formula that would read itself is refused.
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

- `document_create` takes headings, paragraphs, bold, italic, code, lists up to three levels, tables and quotes. A local PNG or JPEG written as `![description](chart.png)` is placed in the page. Images in headings, lists, tables and links, and web addresses, are not placed: the description is written and the result carries a warning.
- **PDF text covers Latin, Greek and Cyrillic**, using fonts shipped with the package. Devanagari, Chinese, Arabic, Hebrew and other scripts are refused, and the message names the first character. `.docx` takes any language.
- Existing files are not replaced unless `overwrite` is set.
- `document_replace_text` needs `oldText` to occur once, or `replaceAll`. When nothing matches but the document has the same words with other capitals, quotes, dashes or spaces, the message shows them. A match cannot cross a paragraph, tab or line break, and the new text takes the formatting of the first character replaced. Without `outputPath` it changes the file you name.
- `presentation_extract` stops at 200,000 characters and sets `truncated`.

## Presentations

```typescript
await matimo.execute('presentation_create', {
  filePath: './review.pptx',
  slides: [
    { title: 'Q3 review', subtitle: 'Sales team' },
    { title: 'Highlights', bullets: ['Revenue up 12%', '  Mostly India'], image: './sales.png' },
    { title: 'Numbers', table: [['Month', 'Sales'], ['Jan', 12]], notes: 'Pause here' },
  ],
});
```

- Every slide has a `title`. A `subtitle` makes a title slide. `bullets` and `image` can share a slide; a `table` needs its own. `notes` are the speaker notes.
- Two leading spaces indent a bullet, and `**bold**` is shown as bold.
- Text size adjusts to fit. A slide with more bullets or table rows than fit is split into "(continued)" slides, and the result says so. An unknown key is refused, with the right one named.
- The whole deck is written in one call; slides cannot be added to a file later.
- Slides are 16:9 in one plain style, 100 at most. Your own templates are not used, and existing presentations cannot be changed.
- The two SDKs write the same slide XML for the same input.

## Charts

```typescript
await matimo.execute('chart_create', {
  filePath: './sales.png', // .png or .svg
  chartType: 'bar', // bar | line | pie | scatter
  labels: ['Jan', 'Feb', 'Mar'],
  series: [[12, 3, 7]], // one list per series
});
```

- Use `.png` to place a chart in a document or slide. `.svg` takes any language; `.png` covers Latin, Greek and Cyrillic.
- A PNG is 1600 by 960 pixels and needs no fonts on the machine.
- Up to 8 series of 500 points. Pie charts take one series of 24 slices at most.
- Scatter charts need numbers as labels, written as text.

## Not included

Changing existing presentations or PDF files, your own templates, and right-to-left or complex scripts in PDF and PNG output.

## Examples

Direct, decorator, approval and LangChain examples are in `typescript/examples/tools/` (`spreadsheet/`, `documents/`). Direct, decorator, approval, LangChain and CrewAI examples are in `python/examples/`.

A [Colab notebook](https://colab.research.google.com/github/tallclub/matimo/blob/main/docs/notebooks/08_spreadsheet_and_document_tools.ipynb) walks through all nine tools in Python without an API key.
