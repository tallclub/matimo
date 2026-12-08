"""Document tools.

Keep in step with typescript/packages/documents/test/unit/documents.test.ts.
"""

from __future__ import annotations

import hashlib
import io
import re
import zipfile
import zlib
from pathlib import Path
from typing import Any
from xml.dom.minidom import parseString

import pytest
import pytest_asyncio
import yaml
from matimo_documents import get_tools_path
from matimo_documents._chart import fmt
from matimo_documents._markdown import parse_markdown
from PIL import Image

from matimo import Matimo
from matimo.errors import ErrorCode, MatimoError

MARKDOWN = """# Report & "plan"

Some **bold**, *italic*, `a < b` and a [site](https://example.com).

- one
  1. nested
- two

1. first

| Name | Qty |
| --- | --- |
| Pen | 12 |

> quoted

```
code line
```

---

![a picture](https://example.com/x.png)
"""
TOOLS = [
    "document_create",
    "document_replace_text",
    "presentation_create",
    "presentation_extract",
    "chart_create",
]
Execute = Any


@pytest_asyncio.fixture
async def execute() -> Execute:
    async def approve(request: Any) -> bool:
        return True

    matimo = await Matimo.init(get_tools_path(), log_level="error", on_approval=approve)

    async def run(tool: str, **params: Any) -> dict[str, Any]:
        result: dict[str, Any] = await matimo.execute(
            tool, {k: str(v) if isinstance(v, Path) else v for k, v in params.items()}
        )
        return result

    return run


@pytest.fixture
def folder(tmp_path: Path) -> Path:
    path = tmp_path / "matimo docs"
    path.mkdir()
    return path


async def rejects(call: Any, message: str | None = None) -> None:
    with pytest.raises(MatimoError) as caught:
        await call
    if message:
        assert message in str(caught.value)
    else:
        assert caught.value.code == ErrorCode.INVALID_PARAMETER


def part_of(file: Path, name: str = "word/document.xml") -> str:
    with zipfile.ZipFile(file) as archive:
        return archive.read(name).decode("utf-8")


def text_of(file: Path) -> str:
    return "".join(re.findall(r"<w:t(?: [^>]*)?>([^<]*)</w:t>", part_of(file)))


def write_zip(file: Path, parts: dict[str, str | bytes]) -> None:
    with zipfile.ZipFile(file, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in parts.items():
            archive.writestr(name, data)


def word(file: Path, body: str, extra: dict[str, str | bytes] | None = None) -> None:
    document = f"<w:document><w:body>{body}</w:body></w:document>"
    write_zip(file, {"word/document.xml": document, **(extra or {})})


def run_xml(text: str) -> str:
    return f"<w:r><w:t>{text}</w:t></w:r>"


@pytest.mark.parametrize("name", TOOLS)
def test_definitions(name: str) -> None:
    path = Path(get_tools_path()) / name / "definition.yaml"
    definition = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert definition["name"] == name
    assert definition["requires_approval"] is True


def test_parses_the_markdown_it_supports() -> None:
    assert [b.type for b in parse_markdown(MARKDOWN)] == [
        "heading", "paragraph", "item", "item", "item", "item",
        "table", "quote", "code", "rule", "paragraph",
    ]  # fmt: skip


@pytest.mark.asyncio
async def test_creates_a_word_document_in_a_new_folder(
    execute: Execute, folder: Path
) -> None:
    file = folder / "new folder" / "report.docx"
    result = await execute(
        "document_create", filePath=file, markdown=MARKDOWN, title="My title"
    )
    assert result["success"] is True
    assert result["format"] == "docx"
    text = text_of(file)
    for wanted in [
        "My title",
        "Report &amp; ",
        "a &lt; b",
        "nested",
        "Pen",
        "code line",
    ]:
        assert wanted in text
    assert "site (https://example.com)" in text
    assert "a picture" in text


@pytest.mark.asyncio
async def test_creates_a_pdf(execute: Execute, folder: Path) -> None:
    file = folder / "report.pdf"
    result = await execute(
        "document_create", filePath=file, markdown=MARKDOWN, title="Café"
    )
    assert result["format"] == "pdf"
    assert file.read_bytes()[:5] == b"%PDF-"


@pytest.mark.asyncio
async def test_any_language_in_word_and_some_in_pdf(execute: Execute, folder: Path) -> None:
    await execute("document_create", filePath=folder / "hi.docx", markdown="नमस्ते")
    assert text_of(folder / "hi.docx") == "नमस्ते"
    await execute(
        "document_create",
        filePath=folder / "ok.pdf",
        markdown="# Ω ₹\n\n> Привет\n\n**Łódź** *Ελλάδα*\n\n```\n\tx → y\n```\n\n| ₹ |\n| - |\n| 4 |",
        title="Zürich",
    )
    for markdown in ["नमस्ते", "שלום", "中文", "| a |\n| - |\n| मूल्य |"]:
        await rejects(
            execute("document_create", filePath=folder / "hi.pdf", markdown=markdown),
            "Character not supported in PDF",
        )
    assert not (folder / "hi.pdf").exists()


@pytest.mark.asyncio
async def test_replaces_a_file_only_when_asked(execute: Execute, folder: Path) -> None:
    file = folder / "a.docx"
    await execute("document_create", filePath=file, markdown="first")
    await rejects(
        execute("document_create", filePath=file, markdown="second"),
        "File already exists",
    )
    await execute("document_create", filePath=file, markdown="second", overwrite=True)
    assert text_of(file) == "second"
    assert [p.name for p in folder.iterdir()] == ["a.docx"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "markdown"),
    [("a.txt", "x"), ("a.docx", "  "), ("a.docx", "x" * 500_001), ("a.docx", "a\x00b")],
    ids=["type", "empty", "long", "control"],
)
async def test_create_rejects_bad_input(
    execute: Execute, folder: Path, name: str, markdown: str
) -> None:
    await rejects(execute("document_create", filePath=folder / name, markdown=markdown))


@pytest.mark.asyncio
async def test_reports_a_file_that_cannot_be_saved(
    execute: Execute, folder: Path
) -> None:
    (folder / "blocked").write_text("")
    await rejects(
        execute(
            "document_create", filePath=folder / "blocked" / "a.docx", markdown="x"
        ),
        "Could not save the file",
    )


@pytest.mark.asyncio
async def test_stays_inside_file_roots(
    execute: Execute, folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (folder / "allowed").mkdir()
    monkeypatch.setenv("MATIMO_FILE_ROOTS", str(folder / "allowed"))
    with pytest.raises(MatimoError):
        await execute("document_create", filePath=folder / "out.docx", markdown="x")
    assert not (folder / "out.docx").exists()


@pytest.mark.asyncio
async def test_replaces_text_split_across_runs(execute: Execute, folder: Path) -> None:
    file = folder / "a.docx"
    word(
        file,
        '<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr>'
        f"{run_xml('Hello wor')}<w:r><w:rPr><w:b/></w:rPr><w:t>ld and</w:t></w:r>"
        f"{run_xml(' more')}</w:p>",
    )
    result = await execute(
        "document_replace_text", filePath=file, oldText="world and", newText="R & <D>"
    )
    assert result["replacements"] == 1
    xml = part_of(file)
    assert '<w:t xml:space="preserve">Hello R &amp; &lt;D&gt;</w:t>' in xml
    assert '<w:rPr><w:b/></w:rPr><w:t xml:space="preserve"></w:t>' in xml
    assert "<w:t> more</w:t>" in xml


@pytest.mark.asyncio
async def test_several_matches_need_replace_all(execute: Execute, folder: Path) -> None:
    file = folder / "a.docx"
    word(
        file,
        f"<w:p>{run_xml('cat cat')}</w:p>",
        {"word/header1.xml": f"<w:hdr><w:p>{run_xml('cat')}</w:p></w:hdr>"},
    )
    params = {"filePath": file, "oldText": "cat", "newText": "dog"}
    await rejects(
        execute("document_replace_text", **params), "Text occurs more than once"
    )
    result = await execute(
        "document_replace_text", **params, replaceAll=True, outputPath=folder / "b.docx"
    )
    assert result["replacements"] == 3
    assert text_of(folder / "b.docx") == "dog dog"
    assert ">dog<" in part_of(folder / "b.docx", "word/header1.xml")
    assert text_of(file) == "cat cat"


@pytest.mark.asyncio
async def test_no_match_across_paragraphs_tabs_or_breaks(
    execute: Execute, folder: Path
) -> None:
    file = folder / "a.docx"
    word(
        file,
        f"<w:p>{run_xml('one')}</w:p><w:p/>"
        f"<w:p>{run_xml('two')}<w:r><w:tab/></w:r>{run_xml('three')}</w:p>",
    )
    for old_text in ["onetwo", "twothree", "absent"]:
        await rejects(
            execute(
                "document_replace_text", filePath=file, oldText=old_text, newText="x"
            ),
            "Text not found",
        )


@pytest.mark.asyncio
async def test_replaces_in_a_created_document(execute: Execute, folder: Path) -> None:
    file = folder / "a.docx"
    await execute("document_create", filePath=file, markdown="Due **next** week")
    await execute(
        "document_replace_text", filePath=file, oldText="next week", newText="Friday"
    )
    assert text_of(file) == "Due Friday"


@pytest.mark.asyncio
@pytest.mark.parametrize(("old_text", "new_text"), [("", "x"), ("a", "two\nlines")])
async def test_replace_rejects_bad_input(
    execute: Execute, folder: Path, old_text: str, new_text: str
) -> None:
    await rejects(
        execute(
            "document_replace_text",
            filePath=folder / "a.docx",
            oldText=old_text,
            newText=new_text,
        )
    )


@pytest.mark.asyncio
async def test_rejects_missing_large_and_non_word_files(
    execute: Execute, folder: Path
) -> None:
    def call(name: str) -> Any:
        return execute(
            "document_replace_text", filePath=folder / name, oldText="a", newText="b"
        )

    await rejects(call("none.docx"), "File not found")
    (folder / "text.docx").write_text("not a zip")
    await rejects(call("text.docx"), "Not a .docx file")
    write_zip(folder / "other.docx", {"a.txt": "x"})
    await rejects(call("other.docx"), "Not a .docx file")
    (folder / "big.docx").write_bytes(bytes(10 * 1024 * 1024 + 1))
    await rejects(call("big.docx"), "File too large")
    word(folder / "bomb.docx", "", {"word/media": bytes(101 * 1024 * 1024)})
    await rejects(call("bomb.docx"), "File too large")


def deck(file: Path, first: str) -> None:
    def slide(text: str) -> str:
        return (
            f"<p:sld><p:sp><a:p><a:r><a:t>{text}</a:t></a:r><a:br/><a:r><a:t>R &amp; D</a:t></a:r>"
            "</a:p><a:p></a:p></p:sp></p:sld>"
        )

    def rels(items: list[tuple[str, str, str]]) -> str:
        links = "".join(
            f'<Relationship Id="{i}" Type="http://x/{t}" Target="{g}"/>'
            for i, t, g in items
        )
        return f"<Relationships>{links}</Relationships>"

    ids = "".join(
        f'<p:sldId id="{n}" r:id="{r}"/>'
        for n, r in [(256, "rId2"), (257, "rId1"), (258, "gone")]
    )
    write_zip(
        file,
        {
            "ppt/presentation.xml": f"<p:presentation><p:sldIdLst>{ids}</p:sldIdLst></p:presentation>",
            "ppt/_rels/presentation.xml.rels": rels(
                [
                    ("rId1", "slide", "slides/slide1.xml"),
                    ("rId2", "slide", "/ppt/slides/slide2.xml"),
                ]
            ),
            "ppt/slides/slide1.xml": slide("shown second"),
            "ppt/slides/slide2.xml": slide(first),
            "ppt/slides/_rels/slide2.xml.rels": rels(
                [("rId1", "notesSlide", "../notesSlides/notesSlide1.xml")]
            ),
            "ppt/notesSlides/notesSlide1.xml": (
                '<p:notes><p:sp><p:ph type="sldNum"/><a:p><a:t>1</a:t></a:p></p:sp>'
                '<p:sp><p:ph type="body" idx="1"/><a:p><a:t>say this</a:t></a:p></p:sp></p:notes>'
            ),
        },
    )


@pytest.mark.asyncio
async def test_slides_in_order_with_notes(execute: Execute, folder: Path) -> None:
    deck(folder / "a.pptx", "shown first")
    result = await execute("presentation_extract", filePath=folder / "a.pptx")
    assert result["slideCount"] == 3
    assert result["truncated"] is False
    assert result["slides"] == [
        {"number": 1, "text": ["shown first\nR & D"], "notes": "say this"},
        {"number": 2, "text": ["shown second\nR & D"], "notes": ""},
    ]


@pytest.mark.asyncio
async def test_slides_stop_at_the_character_limit(
    execute: Execute, folder: Path
) -> None:
    deck(folder / "a.pptx", "x" * 200_001)
    result = await execute("presentation_extract", filePath=folder / "a.pptx")
    assert result["slides"] == []
    assert result["truncated"] is True


@pytest.mark.asyncio
async def test_rejects_a_file_that_is_not_a_presentation(
    execute: Execute, folder: Path
) -> None:
    word(folder / "a.pptx", "")
    await rejects(
        execute("presentation_extract", filePath=folder / "a.pptx"), "Not a .pptx file"
    )


async def draw(execute: Execute, folder: Path, **extra: Any) -> str:
    file = folder / "c.svg"
    params: dict[str, Any] = {
        "chartType": "bar",
        "labels": ["a", "b"],
        "series": [[1, -2]],
    }
    await execute(
        "chart_create", **{**params, "filePath": file, "overwrite": True, **extra}
    )
    return file.read_text(encoding="utf-8")


def test_formats_numbers_like_the_typescript_tool() -> None:
    assert [fmt(v) for v in [1.005, -0.001, 2.5, -3.456, 100]] == [
        "1",
        "0",
        "2.5",
        "-3.46",
        "100",
    ]


@pytest.mark.asyncio
async def test_bars_with_title_axis_names_and_legend(
    execute: Execute, folder: Path
) -> None:
    svg = await draw(
        execute,
        folder,
        series=[[1, -2], [3, 4]],
        seriesNames=["x & y", "z"],
        title="<T>",
        xLabel="month",
        yLabel="total",
    )
    assert svg.count("<rect ") == 7
    assert "&lt;T&gt;" in svg
    assert "x &amp; y" in svg
    assert "rotate(-90" in svg
    assert svg.endswith("</svg>\n")


@pytest.mark.asyncio
async def test_lines_show_only_some_labels(execute: Execute, folder: Path) -> None:
    labels = [f"L{i}" for i in range(30)]
    svg = await draw(
        execute, folder, chartType="line", labels=labels, series=[[5] * 30]
    )
    assert "<polyline" in svg
    assert ">L3<" in svg
    assert ">L1<" not in svg


@pytest.mark.asyncio
async def test_pie_and_scatter(execute: Execute, folder: Path) -> None:
    assert "b (75%)" in await draw(execute, folder, chartType="pie", series=[[1, 3]])
    assert '<circle cx="280"' in await draw(
        execute, folder, chartType="pie", series=[[5, 0]]
    )
    svg = await draw(execute, folder, chartType="scatter", labels=["0.5", "10"])
    assert svg.count("<circle ") == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "extra",
    [
        {"chartType": "radar"},
        {"labels": []},
        {"series": []},
        {"series": [[1]]},
        {"series": [[1, 1e13]]},
        {"seriesNames": ["one", "two"]},
        {"title": "x" * 201},
        {"chartType": "pie", "series": [[1, -1]]},
        {"chartType": "pie", "series": [[0, 0]]},
        {"chartType": "pie", "series": [[1, 2], [1, 2]]},
        {"chartType": "scatter", "labels": ["1", "two"]},
        {"filePath": "c.gif"},
    ],
)
async def test_chart_rejects_bad_input(
    execute: Execute, folder: Path, extra: dict[str, Any]
) -> None:
    with pytest.raises(MatimoError):
        await draw(execute, folder, **extra)
    assert not (folder / "c.svg").exists()


@pytest.mark.asyncio
async def test_chart_keeps_an_existing_file(execute: Execute, folder: Path) -> None:
    params: dict[str, Any] = {"chartType": "bar", "labels": ["a"], "series": [[1]]}
    await execute("chart_create", filePath=folder / "c.svg", **params)
    await rejects(
        execute("chart_create", filePath=folder / "c.svg", **params),
        "File already exists",
    )


async def _message(call: Any) -> str:
    with pytest.raises(MatimoError) as caught:
        await call
    return str(caught.value)


@pytest.mark.asyncio
async def test_shows_the_text_the_document_does_have(execute: Execute, folder: Path) -> None:
    file = str(folder / "a.docx")
    await execute(
        "document_create", filePath=file, markdown="Between Initech and the client\u2019s agent."
    )

    async def replace(old: str) -> str:
        return await _message(
            execute("document_replace_text", filePath=file, oldText=old, newText="x")
        )

    assert (
        'Text not found. There is no exact match, but the document has "Initech"'
        in await replace("INITECH")
    )
    assert 'has "client\u2019s"' in await replace("client's")
    assert "Read the document with extract_from_file" in await replace("Globex")
    assert "Replace one line at a time" in await replace("a\nb")


@pytest.mark.asyncio
async def test_explains_the_shape_of_series(execute: Execute, folder: Path) -> None:
    async def draw(series: Any, kind: str = "bar", **extra: Any) -> str:
        return await _message(
            execute(
                "chart_create",
                filePath=str(folder / "c.svg"),
                chartType=kind,
                labels=["a", "b", "c"],
                series=series,
                **extra,
            )
        )

    assert "Send [[12, 3.5, 7]]." in await draw([[12.0], [3.5], [7]])
    assert "Series 1 has 2 numbers for 3 labels." in await draw([[1, 2]])
    assert "A pie chart takes one series and there are 2." in await draw(
        [[1, 2, 3], [1, 2, 3]], "pie"
    )
    assert "there are 1 series and 2 names" in await draw([[1, 2, 3]], seriesNames=["a", "b"])


@pytest.mark.asyncio
async def test_names_the_extension_character_and_way_out(execute: Execute, folder: Path) -> None:
    old = execute("document_create", filePath=str(folder / "a.doc"), markdown="x")
    assert "filePath must end in .docx or .pdf. Save old Office files" in await _message(old)
    hindi = execute("document_create", filePath=str(folder / "a.pdf"), markdown="\u0915")
    assert (
        "(U+0915) cannot be shown: PDF output covers Latin, Greek and Cyrillic text"
        in await _message(hindi)
    )


@pytest.mark.asyncio
async def test_warns_about_images_not_placed(execute: Execute, folder: Path) -> None:
    result = await execute(
        "document_create",
        filePath=str(folder / "i.docx"),
        markdown="![logo](https://x.example/l.png)\n\n- ![in a list](l.png)",
    )
    assert result["images"] == 0
    assert (
        "the description was written instead: https://x.example/l.png, l.png."
        in result["warnings"][0]
    )
    plain = await execute("document_create", filePath=str(folder / "n.docx"), markdown="x")
    assert "warnings" not in plain


# The same slides and messages are used in the TypeScript tests.
DECK_HASH = "f37c75829c47def1a730cab9c1a0a6ee6ffae3931b6ee2b8418de6d943a979e2"
LONG = "x" * 1000
SLIDES: list[dict[str, Any]] = [
    {"title": "Q3 review", "subtitle": "Sales"},
    {
        "title": "Points",
        "bullets": ["A **bold** point", "  indented", "- dashed\nsecond line"],
        "notes": "say this\nand this",
    },
    {
        "title": "Numbers",
        "table": [["Item", "Qty"], ["Pen", 12.0], ["Ink", 2.5], ["Box", True], [None]],
    },
]
BAD_SLIDES: list[tuple[str, Any]] = [
    ("slides must be a list of 1 to 100 slides", []),
    ("Slide 1: each slide is an object", ["Title"]),
    ("Slide 1: title is required.", [{"bullets": ["x"]}]),
    ('unknown key "content". Use "bullets".', [{"title": "t", "content": ["x"]}]),
    ('unknown key "colour". The keys are', [{"title": "t", "colour": "red"}]),
    ("Slide 2: bullets must be a list", [{"title": "t"}, {"title": "t", "bullets": "x"}]),
    ("each bullet must be text", [{"title": "t", "bullets": [1]}]),
    ("table must be a list of rows", [{"title": "t", "table": ["a", "b"]}]),
    ("table must be a list of rows", [{"title": "t", "table": [[]]}]),
    ("each table cell must be text", [{"title": "t", "table": [[{"a": 1}]]}]),
    ("a table needs a slide of its own", [{"title": "t", "table": [["a"]], "bullets": ["x"]}]),
    ("subtitle is for a title slide", [{"title": "t", "subtitle": "s", "bullets": ["x"]}]),
    ("it has 201 bullets", [{"title": "t", "bullets": ["x"] * 201}]),
    ("the limit is 200 by 10", [{"title": "t", "table": [["x"]] * 201}]),
    ("one of its table rows is too tall", [{"title": "t", "table": [[LONG] * 10]}]),
    ("the limit is 100", [{"title": "t", "bullets": ["x"] * 30}] * 60),
    ("its title is too long", [{"title": "x" * 131}]),
    ("title must be text", [{"title": "a\u0000"}]),
    ("Image not found", [{"title": "t", "image": "none.png"}]),
    ("Images are not fetched", [{"title": "t", "image": "https://x.example/a.png"}]),
]


async def png(execute: Execute, folder: Path, name: str) -> None:
    await execute(
        "chart_create",
        filePath=folder / name,
        chartType="bar",
        labels=["a", "b"],
        series=[[1, 2]],
    )


@pytest.mark.asyncio
async def test_draws_a_png_at_twice_the_size(execute: Execute, folder: Path) -> None:
    await png(execute, folder, "c.png")
    data = (folder / "c.png").read_bytes()
    assert data[1:4] == b"PNG"
    assert [int.from_bytes(data[i : i + 4]) for i in (16, 20)] == [1600, 960]


@pytest.mark.asyncio
async def test_png_refuses_text_that_svg_takes(execute: Execute, folder: Path) -> None:
    params: dict[str, Any] = {"chartType": "bar", "labels": ["\u0915"], "series": [[1]]}
    await rejects(
        execute("chart_create", filePath=folder / "h.png", **params),
        "Use a path ending in .svg instead.",
    )
    await execute("chart_create", filePath=folder / "h.svg", **params)


@pytest.mark.asyncio
async def test_places_images_beside_the_document_too(execute: Execute, folder: Path) -> None:
    await png(execute, folder, "my chart.png")
    markdown = "Before ![the chart](<my chart.png>) after.\n\n> ![again](my%20chart.png)"
    result = await execute("document_create", filePath=folder / "r.docx", markdown=markdown)
    assert result["images"] == 2
    with zipfile.ZipFile(folder / "r.docx") as archive:
        assert any(n.startswith("word/media/") for n in archive.namelist())
    assert 'descr="the chart"' in part_of(folder / "r.docx")
    assert text_of(folder / "r.docx") == "Before  after."
    result = await execute("document_create", filePath=folder / "r.pdf", markdown=markdown)
    assert result["images"] == 2
    assert b"/Subtype /Image" in (folder / "r.pdf").read_bytes()
    await execute(
        "document_create",
        filePath=folder / "long.pdf",
        markdown="line\n\n" * 30 + "![c](<my chart.png>)",
    )


@pytest.mark.asyncio
async def test_places_a_jpeg_without_the_usual_header(execute: Execute, folder: Path) -> None:
    buffer = io.BytesIO()
    Image.new("RGB", (8, 8), "red").save(buffer, "JPEG")
    data = buffer.getvalue()
    # Drop the JFIF segment, which python-docx needs to recognise a JPEG.
    start = data.index(b"\xff\xe0")
    length = int.from_bytes(data[start + 2 : start + 4])
    (folder / "plain.jpg").write_bytes(data[:start] + data[start + 2 + length :])
    result = await execute(
        "document_create", filePath=folder / "j.docx", markdown="![j](plain.jpg)"
    )
    assert result["images"] == 1


@pytest.mark.asyncio
async def test_unbracketed_paths_with_spaces(execute: Execute, folder: Path) -> None:
    await png(execute, folder, "my chart.png")
    markdown = "![a](my chart.png)\n\n![b]( ./my chart.png )\n\n`![c](my chart.png)`"
    result = await execute("document_create", filePath=folder / "s.docx", markdown=markdown)
    assert result["images"] == 2
    assert text_of(folder / "s.docx") == "![c](my chart.png)"
    full = folder / "my chart.png"
    result = await execute("document_create", filePath=folder / "t.docx", markdown=f"![d]({full})")
    assert result["images"] == 1


@pytest.mark.asyncio
async def test_says_what_is_wrong_with_an_image(execute: Execute, folder: Path) -> None:
    await png(execute, folder, "good.png")
    good = (folder / "good.png").read_bytes()
    (folder / "bad.png").write_bytes(good[:60] + bytes([7]) * 140 + good[200:])
    (folder / "cut.jpg").write_bytes(bytes([0xFF, 0xD8, 0xFF, 0xC0, 0, 17, 8, 0, 9, 0, 9]))
    (folder / "text.png").write_text("not a picture")
    huge = good[:16] + (10_000).to_bytes(4) * 2 + good[24:29]
    crc = zlib.crc32(huge[12:29]).to_bytes(4)
    (folder / "huge.png").write_bytes(huge + crc + good[33:])
    (folder / "heavy.png").write_bytes(bytes(10 * 1024 * 1024 + 1))
    Image.new("RGB", (8, 8)).save(folder / "woven.png", interlace=True)

    def place(name: str) -> Any:
        return execute("document_create", filePath=folder / "x.pdf", markdown=f"![x]({name})")

    await rejects(place("none.png"), "Image not found")
    for name in ["bad.png", "cut.jpg", "text.png"]:
        await rejects(place(name), "not a readable PNG or JPEG")
    await rejects(place("huge.png"), "Image too large")
    await rejects(place("heavy.png"), "Image too large")
    await rejects(
        execute(
            "document_create",
            filePath=folder / "x.docx",
            markdown="![x](good.png)\n\n" * 51,
        ),
        "Too many images",
    )
    assert not (folder / "x.pdf").exists()


@pytest.mark.asyncio
async def test_finds_a_relative_image_when_the_working_folder_is_not_allowed(
    execute: Execute, folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    await png(execute, folder, "near.png")
    monkeypatch.setenv("MATIMO_FILE_ROOTS", str(folder))

    def place(name: str, image: str) -> Any:
        return execute("document_create", filePath=folder / name, markdown=f"![x]({image})")

    assert (await place("a.docx", "near.png"))["images"] == 1
    await rejects(place("b.docx", "gone.png"), "Image not found")
    await rejects(place("c.docx", "../escape.png"), "outside the allowed file roots")


@pytest.mark.asyncio
async def test_images_stay_inside_file_roots(
    execute: Execute, folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    await png(execute, folder, "secret.png")
    (folder / "allowed").mkdir()
    monkeypatch.setenv("MATIMO_FILE_ROOTS", str(folder / "allowed"))
    with pytest.raises(MatimoError):
        await execute(
            "document_create",
            filePath=folder / "allowed" / "a.docx",
            markdown=f"![x](<{(folder / 'secret.png').as_posix()}>)",
        )
    assert not (folder / "allowed" / "a.docx").exists()


async def build(execute: Execute, folder: Path, slides: Any, name: str = "d.pptx") -> Any:
    return await execute("presentation_create", filePath=folder / name, slides=slides, overwrite=True)


@pytest.mark.asyncio
async def test_writes_slides_that_extract_reads_back(execute: Execute, folder: Path) -> None:
    assert (await build(execute, folder, SLIDES))["slideCount"] == 3
    read = await execute("presentation_extract", filePath=folder / "d.pptx")
    assert read["slides"] == [
        {"number": 1, "text": ["Q3 review", "Sales"], "notes": ""},
        {
            "number": 2,
            "text": ["Points", "A bold point", "indented", "dashed", "second line"],
            "notes": "say this\nand this",
        },
        {
            "number": 3,
            "text": ["Numbers", "Item", "Qty", "Pen", "12", "Ink", "2.5", "Box", "true"],
            "notes": "",
        },
    ]
    second = part_of(folder / "d.pptx", "ppt/slides/slide2.xml")
    assert 'b="1"/><a:t>bold</a:t>' in second
    assert '<a:pPr lvl="1"/>' in second
    with zipfile.ZipFile(folder / "d.pptx") as archive:
        for name in archive.namelist():
            parseString(archive.read(name))


@pytest.mark.asyncio
async def test_writes_the_same_xml_as_the_typescript_tool(execute: Execute, folder: Path) -> None:
    await build(execute, folder, SLIDES)
    digest = hashlib.sha256()
    with zipfile.ZipFile(folder / "d.pptx") as archive:
        for name in sorted(archive.namelist()):
            digest.update(name.encode())
            digest.update(archive.read(name))
    assert digest.hexdigest() == DECK_HASH


@pytest.mark.asyncio
async def test_splits_what_does_not_fit(execute: Execute, folder: Path) -> None:
    bullets = [f"item {i}" for i in range(1, 25)]
    table: list[list[Any]] = [["Id"], *[[i] for i in range(1, 41)]]
    result = await build(
        execute,
        folder,
        [{"title": "List", "bullets": bullets, "notes": "once"}, {"title": "Rows", "table": table}],
    )
    assert [w.split(" and ")[0] for w in result["warnings"]] == [
        "Slide 1 did not fit",
        "Slide 2 did not fit",
    ]
    slides = (await execute("presentation_extract", filePath=folder / "d.pptx"))["slides"]
    lists = [s for s in slides if s["text"][0].startswith("List")]
    assert len(lists) > 1
    assert [line for s in lists for line in s["text"][1:]] == bullets
    assert [s["notes"] for s in lists] == ["once", *[""] * (len(lists) - 1)]
    assert lists[1]["text"][0] == "List (continued)"
    rows = [s for s in slides if s["text"][0].startswith("Rows")]
    assert all(s["text"][1] == "Id" for s in rows)
    assert [line for s in rows for line in s["text"][2:]] == [str(r[0]) for r in table[1:]]


@pytest.mark.asyncio
async def test_places_a_picture_on_a_slide(execute: Execute, folder: Path) -> None:
    await png(execute, folder, "c.png")
    await build(
        execute,
        folder,
        [
            {"title": "Both", "bullets": ["one"], "image": "c.png"},
            {"title": "Alone", "image": str(folder / "c.png")},
        ],
    )
    assert 'descr="c.png"' in part_of(folder / "d.pptx", "ppt/slides/slide1.xml")
    with zipfile.ZipFile(folder / "d.pptx") as archive:
        names = archive.namelist()
    assert {"ppt/media/image1.png", "ppt/media/image2.png"} <= set(names)
    assert not any(n.startswith("ppt/notesSlides/") for n in names)


@pytest.mark.asyncio
@pytest.mark.parametrize(("message", "slides"), BAD_SLIDES, ids=range(len(BAD_SLIDES)))
async def test_says_what_is_wrong_with_slides(
    execute: Execute, folder: Path, message: str, slides: Any
) -> None:
    await rejects(build(execute, folder, slides), message)
    assert not (folder / "d.pptx").exists()


@pytest.mark.asyncio
async def test_presentation_keeps_files_and_stays_inside_roots(
    execute: Execute, folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    await build(execute, folder, SLIDES)
    await rejects(
        execute("presentation_create", filePath=folder / "d.pptx", slides=SLIDES),
        "File already exists",
    )
    await rejects(build(execute, folder, SLIDES, "d.ppt"), "Save old Office files")
    (folder / "allowed").mkdir()
    monkeypatch.setenv("MATIMO_FILE_ROOTS", str(folder / "allowed"))
    with pytest.raises(MatimoError):
        await build(execute, folder, SLIDES, "out.pptx")
    assert not (folder / "out.pptx").exists()
