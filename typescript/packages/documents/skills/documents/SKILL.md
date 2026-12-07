---
name: documents
description: How to create documents and charts, change Word text and read slides with Matimo's document tools.
---

# Documents and Charts

## When to Apply

- A Word or PDF file from your own text: `document_create`.
- Changing wording in an existing Word file: `document_replace_text`.
- Reading a PowerPoint: `presentation_extract`. For Word or PDF text, use `extract_from_file`.
- A chart image: `chart_create`.

## Creating Documents

Write Markdown: `#` headings, `-` and `1.` lists (up to three levels), tables, `**bold**`, `*italic*`, backticks and `>` quotes. Images are not included.

PDF supports Latin characters only. For Hindi, Chinese, Arabic, emoji and other scripts, create a `.docx`.

## Changing a Word File

1. Read it with `extract_from_file` to copy the exact wording.
2. Give enough text to match once, or set `replaceAll`.
3. A match cannot cross a paragraph, tab or line break; change each part separately.
4. Prefer `outputPath` so the original stays as it was.

## Charts

- `labels` and each list in `series` must be the same length. One series is `[[1, 2, 3]]`.
- Pie charts take one series, 24 slices at most.
- Scatter charts need numbers as labels, written as text.
- To put a chart in a document, tell the user the `.svg` path: `document_create` does not embed images.

## Errors

| Message                        | What to do                                             |
| ------------------------------ | ------------------------------------------------------ |
| File already exists            | Choose another name, or ask before setting `overwrite` |
| Text not found                 | Read the file again and copy the exact text            |
| Character not supported in PDF | Create a `.docx`                                       |
