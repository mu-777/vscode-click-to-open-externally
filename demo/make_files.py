"""デモで開くファイル（budget.xlsx など）を作る。使い方: python make_files.py <出力フォルダ>"""
import sys
from pathlib import Path

from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.styles import Font, PatternFill
from PIL import Image
from pptx import Presentation

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)

wb = Workbook()
ws = wb.active
ws.title = "Budget"
ws.append(["Item", "Plan", "Actual"])
for row in [("Design", 1200, 1100), ("Development", 4800, 5200), ("Testing", 1500, 1300), ("Marketing", 2000, 1750)]:
    ws.append(row)
ws.append(["Total", "=SUM(B2:B5)", "=SUM(C2:C5)"])
for c in ws[1]:
    c.font = Font(bold=True, color="FFFFFF")
    c.fill = PatternFill("solid", fgColor="217346")
for c in ws[6]:
    c.font = Font(bold=True)
ws.column_dimensions["A"].width = 16
chart = BarChart()
chart.title = "Plan vs. Actual"
chart.add_data(Reference(ws, min_col=2, max_col=3, min_row=1, max_row=5), titles_from_data=True)
chart.set_categories(Reference(ws, min_col=1, min_row=2, max_row=5))
chart.width, chart.height = 13, 7.5
ws.add_chart(chart, "A8")
wb.save(out / "budget.xlsx")

prs = Presentation()
slide = prs.slides.add_slide(prs.slide_layouts[0])
slide.shapes.title.text = "Project proposal"
slide.placeholders[1].text = "Kickoff"
prs.save(out / "proposal.pptx")

Image.new("RGB", (640, 400), "#2f9bff").save(out / "photo.png")
(out / "notes.md").write_text("# Notes\n", encoding="utf-8")
