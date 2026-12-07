"""Document tools.

Keep in step with typescript/packages/documents/test/unit/documents.test.ts.
"""

from __future__ import annotations

import re
import zipfile
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
import yaml
from matimo_documents import get_tools_path
from matimo_documents._chart import fmt
from matimo_documents._markdown import parse_markdown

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

![a picture](x.png)
"""
TOOLS = [
    "document_create",
    "document_replace_text",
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
async def test_any_language_in_word_only_latin_in_pdf(
    execute: Execute, folder: Path
) -> None:
    await execute("document_create", filePath=folder / "hi.docx", markdown="नमस्ते")
    assert text_of(folder / "hi.docx") == "नमस्ते"
    await rejects(
        execute("document_create", filePath=folder / "hi.pdf", markdown="नमस्ते"),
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
        {"filePath": "c.png"},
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
    rupee = execute("document_create", filePath=str(folder / "a.pdf"), markdown="\u20b94")
    assert (
        "(U+20B9) cannot be shown: PDF output covers Latin characters only. Use a .docx path"
        in await _message(rupee)
    )


@pytest.mark.asyncio
async def test_warns_that_images_are_left_out(execute: Execute, folder: Path) -> None:
    result = await execute(
        "document_create", filePath=str(folder / "i.docx"), markdown="![logo](l.png)"
    )
    assert result["warnings"] == ["Images were not embedded; their alt text was written instead."]
    plain = await execute("document_create", filePath=str(folder / "n.docx"), markdown="x")
    assert "warnings" not in plain
