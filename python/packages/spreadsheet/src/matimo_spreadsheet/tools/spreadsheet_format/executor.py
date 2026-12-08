"""Spreadsheet Format tool.

Mirrors: typescript/packages/spreadsheet/tools/spreadsheet_format/index.ts
"""

from __future__ import annotations

from typing import Any

from matimo_spreadsheet._format import apply_format
from matimo_spreadsheet._workbook import (
    find_sheet,
    load,
    one_at_a_time,
    open_parts,
    read_bytes,
    resolve_workbook_path,
    save_bytes,
)


async def run(params: dict[str, Any]) -> dict[str, Any]:
    resolved = resolve_workbook_path(params.get("filePath"))
    with one_at_a_time(resolved):
        data = read_bytes(resolved)
        name = find_sheet(load(resolved, data), params.get("sheet")).title
        file = open_parts(resolved, data)
        applied = apply_format(file, file.sheet(name), params)
        save_bytes(file.to_bytes(), resolved, data)
        return {"success": True, "filePath": str(resolved), "sheet": name, **applied}
