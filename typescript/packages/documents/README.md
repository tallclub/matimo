# @matimo/documents

Create documents, presentations and charts, change Word text and read slides with Matimo. No credentials and no network.

## Tools

| Tool                    | What it does                                            | Risk   |
| ----------------------- | ------------------------------------------------------- | ------ |
| `document_create`       | A `.docx` or `.pdf` from Markdown, with images          | medium |
| `document_replace_text` | Replace exact text in a `.docx`, keeping its formatting | medium |
| `presentation_create`   | A `.pptx` from slides: bullets, tables, images, notes   | medium |
| `presentation_extract`  | Text and speaker notes of each slide in a `.pptx`       | low    |
| `chart_create`          | A bar, line, pie or scatter chart as `.png` or `.svg`   | medium |

## Install

```bash
npm install @matimo/core @matimo/documents
```

## How it behaves

- Local files only, 10 MB at most to read. Paths follow `MATIMO_FILE_ROOTS`, images included. Nothing is fetched from the network.
- Every tool asks for approval, reading included.
- Existing files are not replaced unless `overwrite` is set. `document_replace_text` changes the file you name unless `outputPath` is given.
- Local PNG and JPEG images are placed in documents and slides. In Markdown they are placed from ordinary paragraphs; elsewhere, and for web addresses, the description is written instead and the result carries a warning.
- PDF text and PNG charts use the DejaVu fonts shipped with the package, so they look the same on every machine. They cover **Latin, Greek and Cyrillic**. Devanagari, Chinese, Arabic, Hebrew and other scripts are refused: use `.docx`, `.pptx` or an `.svg` chart.
- `presentation_create` writes 16:9 slides in one plain style. Text size adjusts to fit, and a slide with too many bullets or rows is split into continuation slides. The whole deck is written in one call. It does not use your own templates and cannot change an existing presentation.
- `document_replace_text` cannot match across paragraphs, tabs or line breaks, and the new text takes the formatting of the first character replaced.

## License

MIT
