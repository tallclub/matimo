# @matimo/documents

Create documents and charts, change Word text and read slides with Matimo. No credentials and no network.

## Tools

| Tool                    | What it does                                            | Risk   |
| ----------------------- | ------------------------------------------------------- | ------ |
| `document_create`       | A `.docx` or `.pdf` from Markdown                       | medium |
| `document_replace_text` | Replace exact text in a `.docx`, keeping its formatting | medium |
| `presentation_extract`  | Text and speaker notes of each slide in a `.pptx`       | low    |
| `chart_create`          | A bar, line, pie or scatter chart saved as `.svg`       | medium |

## Install

```bash
npm install @matimo/core @matimo/documents
```

## How it behaves

- Local files only, 10 MB at most to read. Paths follow `MATIMO_FILE_ROOTS`. Nothing is fetched from the network.
- Every tool asks for approval, reading included.
- Existing files are not replaced unless `overwrite` is set. `document_replace_text` changes the file you name unless `outputPath` is given.
- **PDF output covers Latin characters only** (the standard PDF fonts). Other scripts are refused; create a `.docx` instead.
- Markdown images are not fetched. Their description appears as text.
- `document_replace_text` cannot match across paragraphs, tabs or line breaks, and the new text takes the formatting of the first character replaced.
- Charts are SVG. PNG output and creating presentations are not included.

## License

MIT
