---
name: documents
description: How to create documents, presentations and charts, change Word text and read slides with Matimo's document tools.
---

# Documents, Slides and Charts

## When to Apply

- A Word or PDF file from your own text: `document_create`.
- A PowerPoint deck: `presentation_create`.
- Changing wording in an existing Word file: `document_replace_text`.
- Reading a PowerPoint: `presentation_extract`. For Word or PDF text, use `extract_from_file`.
- A chart image: `chart_create`.

Existing presentations cannot be changed. Read one, then create a new file.

## Putting a Chart in a Report or Deck

1. `chart_create` with a path ending in `.png`. Wait for it to finish.
2. `document_create` with `![Sales by month](sales.png)` on its own line, or `presentation_create` with `"image": "sales.png"` on a slide.

Use `.svg` only for a chart that stands alone.

## Creating Documents

Write Markdown: `#` headings, `-` and `1.` lists (up to three levels), tables, `**bold**`, `*italic*`, backticks and `>` quotes.

Images are local PNG or JPEG files, placed in ordinary paragraphs: not in headings, lists, tables or links. Nothing is fetched from the network.

PDF text covers Latin, Greek and Cyrillic. For Hindi, Chinese, Arabic, Hebrew and other scripts, create a `.docx`.

## Creating Presentations

`slides` is a list of objects. Every slide has a `title`, and any of:

| Key        | What it is                                                                    |
| ---------- | ----------------------------------------------------------------------------- |
| `subtitle` | Makes a title or section slide; nothing else goes on it                       |
| `bullets`  | List of strings. Two leading spaces indent one; `**bold**` works              |
| `table`    | List of rows, the first is the heading. No bullets or image on the same slide |
| `image`    | Local PNG or JPEG, alone or beside bullets                                    |
| `notes`    | Speaker notes                                                                 |

```json
[
  { "title": "Q3 review", "subtitle": "Sales team" },
  { "title": "Highlights", "bullets": ["Revenue up 12%", "  Mostly India"], "image": "sales.png" },
  {
    "title": "Numbers",
    "table": [
      ["Month", "Sales"],
      ["Jan", 12]
    ],
    "notes": "Pause here"
  }
]
```

Send the whole deck in one call: slides cannot be added to a file later, and a second call with `overwrite` replaces it.

Keep a slide to about six short bullets. Text shrinks to fit, and a slide with too many bullets or rows is split into "(continued)" slides.

## Changing a Word File

1. Read it with `extract_from_file` to copy the exact wording.
2. Give enough text to match once, or set `replaceAll`.
3. A match cannot cross a paragraph, tab or line break; change each part separately.
4. Prefer `outputPath` so the original stays as it was.

## Charts

- `labels` and each list in `series` must be the same length. One series is `[[1, 2, 3]]`.
- Pie charts take one series, 24 slices at most.
- Scatter charts need numbers as labels, written as text.
- Text in a `.png` covers Latin, Greek and Cyrillic; `.svg` takes any language.

## Errors

Each message says why and what to do next.

| Message starts with     | What to do                                             |
| ----------------------- | ------------------------------------------------------ |
| File already exists     | Choose another name, or ask before setting `overwrite` |
| Text not found          | Read the file again and copy the exact text            |
| Character not supported | PDF: create a `.docx`. PNG chart: use `.svg`           |
| Image not found         | Create the image first, then the document or deck      |
| Unsupported image       | Save charts as `.png`, not `.svg`                      |
| Invalid slide           | Fix the slide named in the message                     |
