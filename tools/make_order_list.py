# -*- coding: utf-8 -*-
"""
生成「学生兑换订单汇总」打印表（A4 纵向，按订单号先后顺序排列，照单发货）。

用法（必须用真 Python，不要用 PATH 里的应用商店壳）：
  "C:\\Users\\admin\\AppData\\Local\\Programs\\Python\\Python37-32\\python.exe" -I tools\\make_order_list.py

可选参数：
  --db PATH          指定 points.db
  --out PATH         指定输出 xlsx
  --status STATUS    pending / shipped / cancelled / all（默认 pending 待发货）
  --since YYYY-MM-DD 只统计该日期（含）之后的订单
  --class 关键词     只统计班级名包含该关键词的班

设计：
  - 只读打开数据库，不影响正在运行的服务
  - 按订单号先后顺序排列，每单一行：序号/订单号/班级/学号/姓名/下单时间/兑换物品/积分/已备
  - 打印时每页重复表头
  - 第二张表：备货汇总（每种物品要备多少份）+ 班级小计
  - 黑白打印友好，灰度配色，无图片
"""

from __future__ import print_function

import argparse
import datetime
import math
import re
import sqlite3
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

BASE = Path(__file__).resolve().parent.parent
DB_PATH = BASE / "points.db"
OUT_PATH = BASE / "output" / "学生兑换订单汇总_待发货.xlsx"

FONT = u"微软雅黑"
BLACK = "FF000000"
GRAY_LINE = "FF808080"

TITLE_FILL = PatternFill(start_color="FFD9D9D9", end_color="FFD9D9D9", fill_type="solid")
CLASS_FILL = PatternFill(start_color="FFE7E7E7", end_color="FFE7E7E7", fill_type="solid")
HEAD_FILL = PatternFill(start_color="FFEFEFEF", end_color="FFEFEFEF", fill_type="solid")

THIN = Side(style="thin", color=BLACK)
MEDIUM = Side(style="medium", color=BLACK)
THIN_BOX = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
BOX_MEDIUM_ROW = Border(left=THIN, right=THIN, top=MEDIUM, bottom=MEDIUM)

CENTER = Alignment(horizontal="center", vertical="center", wrap_text=True)
LEFT = Alignment(horizontal="left", vertical="center", wrap_text=True)

# A:序号 B:学号 C:姓名 D:下单时间 E:兑换物品 F:积分 G:已备
# A:序号 B:订单号 C:班级 D:学号 E:姓名 F:下单时间 G:兑换物品 H:积分 I:已备
COL_WIDTHS = {"A": 5.5, "B": 8, "C": 12, "D": 6.5, "E": 11, "F": 12.5, "G": 40, "H": 7.5, "I": 7.5}
COL_TITLES = (u"序号", u"订单号", u"班级", u"学号", u"姓名",
              u"下单时间", u"兑换物品", u"积分", u"已备")
NCOL = len(COL_TITLES)

STATUS_LABEL = {
    u"pending": u"待发货",
    u"shipped": u"已发货",
    u"cancelled": u"已取消",
    u"all": u"全部",
}



def display_width(text):
    """中文按 2 个宽度单位、英文按 1 个估算，用来算行高。"""
    width = 0
    for ch in text:
        width += 2 if ord(ch) > 127 else 1
    return width


def wrap_lines(text, capacity=50):
    if not text:
        return 1
    return max(1, int(math.ceil(display_width(text) / float(capacity))))


def item_text(items):
    parts = []
    for it in items:
        name = (it["product_name"] or u"未知物品").strip()
        qty = it["quantity"] or 1
        parts.append(u"%s×%d" % (name, qty))
    return u"、".join(parts)


def class_key(name):
    m = re.search(r"(\d{4})级(\d+)班", name or "")
    if m:
        return (0, int(m.group(1)), int(m.group(2)), name)
    m = re.search(r"(\d+)", name or "")
    if m:
        return (1, int(m.group(1)), 0, name or u"")
    return (2, 0, 0, name or u"")


def parse_date(value):
    """created_at 形如 2026-11-25 15:03:39。"""
    try:
        return datetime.datetime.strptime(value[:19], "%Y-%m-%d %H:%M:%S")
    except Exception:
        return datetime.datetime(1970, 1, 1)


def connect_readonly(db_path):
    uri = "file:%s?mode=ro" % str(db_path).replace("\\", "/")
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=8000")
    return conn


def fetch_orders(conn, status, since, class_kw):
    where = []
    params = []
    if status and status != "all":
        where.append("o.status=?")
        params.append(status)
    if since:
        where.append("o.created_at >= ?")
        params.append(since + " 00:00:00")
    if class_kw:
        where.append("c.name LIKE ?")
        params.append(u"%" + class_kw + u"%")
    sql = """
      SELECT o.id, o.created_at, o.total_points, o.status,
             s.id AS student_id, s.name AS student_name, s.student_number,
             c.name AS class_name
        FROM orders o
        JOIN students s ON s.id = o.student_id
        JOIN classes c ON c.id = s.class_id
    """
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY o.id"
    rows = conn.execute(sql, params).fetchall()

    items_by_order = {}
    for r in conn.execute("SELECT order_id, product_name, quantity, points_per_item FROM order_items"):
        items_by_order.setdefault(r["order_id"], []).append(r)

    orders = []
    for r in rows:
        d = dict(r)
        d["items"] = items_by_order.get(d["id"], [])
        d["dt"] = parse_date(d["created_at"])
        d["date"] = d["dt"].strftime("%Y-%m-%d")
        d["time"] = d["dt"].strftime("%H:%M")
        d["item_text"] = item_text(d["items"])
        orders.append(d)
    return orders


def fmt_money(value):
    value = float(value or 0)
    if abs(value - round(value)) < 1e-9:
        return u"%d" % int(round(value))
    return (u"%.1f" % value).rstrip("0").rstrip(".")


def setup_page(ws):
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.page_setup.orientation = "portrait"
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.page_margins.left = 0.4
    ws.page_margins.right = 0.4
    ws.page_margins.top = 0.55
    ws.page_margins.bottom = 0.5
    ws.page_margins.header = 0.2
    ws.page_margins.footer = 0.2
    ws.oddFooter.center.text = u"第 &P 页 / 共 &N 页"
    ws.oddFooter.center.size = 9
    ws.oddFooter.center.font = FONT
    ws.oddFooter.center.color = "666666"
    for col, width in COL_WIDTHS.items():
        ws.column_dimensions[col].width = width


def style_merged_row(ws, row, ncol, font, alignment, fill=None, border=None):
    """合并单元格的底色和边框要铺到整段，否则部分阅读器只画左上角那一格。"""
    for col in range(1, ncol + 1):
        c = ws.cell(row=row, column=col)
        c.font = font
        c.alignment = alignment
        if fill is not None:
            c.fill = fill
        if border is not None:
            c.border = border


def write_title(ws, row, status_label, orders, generated):
    dates = sorted({o["date"] for o in orders})
    if dates:
        span = dates[0] if len(dates) == 1 else u"%s 至 %s" % (dates[0], dates[-1])
    else:
        span = u"—"
    total_points = sum(float(o["total_points"] or 0) for o in orders)
    students = len({o["student_id"] for o in orders})
    classes = len({o["class_name"] for o in orders})

    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=NCOL)
    c = ws.cell(row=row, column=1, value=u"学生积分兑换订单汇总（%s）" % status_label)
    style_merged_row(ws, row, NCOL, Font(name=FONT, size=16, bold=True, color=BLACK), CENTER, TITLE_FILL)
    ws.row_dimensions[row].height = 32

    ws.merge_cells(start_row=row + 1, start_column=1, end_row=row + 1, end_column=NCOL)
    c = ws.cell(row=row + 1, column=1, value=(
        u"下单日期：%s　｜　%d 个班　%d 名学生　%d 单　合计 %s 积分"
        % (span, classes, students, len(orders), fmt_money(total_points))))
    style_merged_row(ws, row + 1, NCOL, Font(name=FONT, size=10, color=BLACK), CENTER)
    ws.row_dimensions[row + 1].height = 20

    ws.merge_cells(start_row=row + 2, start_column=1, end_row=row + 2, end_column=NCOL)
    c = ws.cell(row=row + 2, column=1, value=(
        u"生成时间：%s　｜　按订单号先后顺序排列，请照单顺序备货发放；发出物品后在系统里点「发货」"
        % generated))
    style_merged_row(ws, row + 2, NCOL, Font(name=FONT, size=9, color="FF666666"), CENTER)
    ws.row_dimensions[row + 2].height = 18
    return row + 3


def write_table_head(ws, row):
    for i, title in enumerate(COL_TITLES, start=1):
        c = ws.cell(row=row, column=i, value=title)
        c.font = Font(name=FONT, size=10, bold=True, color=BLACK)
        c.alignment = CENTER
        c.fill = HEAD_FILL
        c.border = THIN_BOX
    ws.row_dimensions[row].height = 22
    return row + 1


def write_order_row(ws, row, idx, order):
    values = (
        idx,
        u"#%d" % order["id"],
        order["class_name"],
        order["student_number"],
        order["student_name"],
        u"%s %s" % (order["date"][5:], order["time"]),
        order["item_text"],
        fmt_money(order["total_points"]),
        u"",
    )
    for i, value in enumerate(values, start=1):
        c = ws.cell(row=row, column=i, value=value)
        c.font = Font(name=FONT, size=10.5, color=BLACK)
        c.border = THIN_BOX
        c.alignment = LEFT if i == 7 else CENTER
    lines = wrap_lines(order["item_text"], capacity=38)
    ws.row_dimensions[row].height = max(22, 16 * lines + 6)
    return row + 1


def build_order_sheet(wb, status_label, all_orders, generated):
    ws = wb.active
    ws.title = u"订单汇总"
    setup_page(ws)

    row = write_title(ws, 1, status_label, all_orders, generated)
    head_row = row
    row = write_table_head(ws, row)

    # 按订单号先后顺序（即下单先后）排列，照单发货
    for idx, order in enumerate(sorted(all_orders, key=lambda o: o["id"]), start=1):
        row = write_order_row(ws, row, idx, order)

    # 签字栏
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=NCOL)
    c = ws.cell(row=row, column=1, value=u"发放人：____________　　发放日期：____________　　核对人：____________")
    style_merged_row(ws, row, NCOL, Font(name=FONT, size=10, color=BLACK),
                     Alignment(horizontal="left", vertical="center"))
    ws.row_dimensions[row].height = 30
    row += 1

    # 打印时每页重复表头
    ws.print_title_rows = "%d:%d" % (head_row, head_row)
    ws.print_area = "A1:%s%d" % (get_column_letter(NCOL), max(1, row - 1))
    return ws


def build_summary_sheet(wb, orders, generated):
    ws = wb.create_sheet(u"备货汇总")
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.page_setup.orientation = "portrait"
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 1
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.page_margins.left = 0.5
    ws.page_margins.right = 0.5
    ws.page_margins.top = 0.55
    ws.page_margins.bottom = 0.5
    for col, width in {"A": 6, "B": 34, "C": 12, "D": 12, "E": 22}.items():
        ws.column_dimensions[col].width = width

    ws.merge_cells("A1:E1")
    c = ws.cell(row=1, column=1, value=u"备货汇总（%d 单）" % len(orders))
    style_merged_row(ws, 1, 5, Font(name=FONT, size=16, bold=True, color=BLACK), CENTER, TITLE_FILL)
    ws.row_dimensions[1].height = 32

    ws.merge_cells("A2:E2")
    c = ws.cell(row=2, column=1, value=u"生成时间：%s　｜　按待发物品合计，备货时逐项打勾" % generated)
    style_merged_row(ws, 2, 5, Font(name=FONT, size=9, color="FF666666"), CENTER)
    ws.row_dimensions[2].height = 18

    # 物品合计
    totals = {}
    for o in orders:
        for it in o["items"]:
            name = (it["product_name"] or u"未知物品").strip()
            rec = totals.setdefault(name, {"qty": 0, "orders": set()})
            rec["qty"] += it["quantity"] or 0
            rec["orders"].add(o["id"])

    row = 4
    heads = (u"序号", u"物品", u"数量", u"涉及单数", u"已备")
    for i, title in enumerate(heads, start=1):
        c = ws.cell(row=row, column=i, value=title)
        c.font = Font(name=FONT, size=11, bold=True, color=BLACK)
        c.alignment = CENTER
        c.fill = HEAD_FILL
        c.border = THIN_BOX
    ws.row_dimensions[row].height = 24
    row += 1

    items = sorted(totals.items(), key=lambda kv: (-kv[1]["qty"], kv[0]))
    for idx, (name, rec) in enumerate(items, start=1):
        values = (idx, name, rec["qty"], len(rec["orders"]), u"")
        for i, value in enumerate(values, start=1):
            c = ws.cell(row=row, column=i, value=value)
            c.font = Font(name=FONT, size=11, color=BLACK)
            c.alignment = LEFT if i == 2 else CENTER
            c.border = THIN_BOX
        ws.row_dimensions[row].height = 22
        row += 1

    total_qty = sum(rec["qty"] for _, rec in items)
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=2)
    c = ws.cell(row=row, column=1, value=u"合计")
    c.font = Font(name=FONT, size=11, bold=True)
    c.alignment = CENTER
    c.border = THIN_BOX
    c2 = ws.cell(row=row, column=2)
    c2.border = THIN_BOX
    c = ws.cell(row=row, column=3, value=total_qty)
    c.font = Font(name=FONT, size=11, bold=True)
    c.alignment = CENTER
    c.border = THIN_BOX
    for col in (4, 5):
        ws.cell(row=row, column=col).border = THIN_BOX
    ws.row_dimensions[row].height = 24
    row += 2

    # 班级小计
    ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=5)
    c = ws.cell(row=row, column=1, value=u"班级小计")
    style_merged_row(ws, row, 5, Font(name=FONT, size=13, bold=True, color=BLACK),
                     Alignment(horizontal="left", vertical="center"), CLASS_FILL, BOX_MEDIUM_ROW)
    ws.row_dimensions[row].height = 26
    row += 1

    heads = (u"序号", u"班级", u"单数", u"人数", u"积分")
    for i, title in enumerate(heads, start=1):
        c = ws.cell(row=row, column=i, value=title)
        c.font = Font(name=FONT, size=11, bold=True, color=BLACK)
        c.alignment = CENTER
        c.fill = HEAD_FILL
        c.border = THIN_BOX
    ws.row_dimensions[row].height = 24
    row += 1

    by_class = {}
    for o in orders:
        by_class.setdefault(o["class_name"], []).append(o)
    for idx, class_name in enumerate(sorted(by_class, key=class_key), start=1):
        cos = by_class[class_name]
        values = (idx, class_name, len(cos),
                  len({o["student_id"] for o in cos}),
                  fmt_money(sum(float(o["total_points"] or 0) for o in cos)))
        for i, value in enumerate(values, start=1):
            c = ws.cell(row=row, column=i, value=value)
            c.font = Font(name=FONT, size=11, color=BLACK)
            c.alignment = LEFT if i == 2 else CENTER
            c.border = THIN_BOX
        ws.row_dimensions[row].height = 22
        row += 1

    values = (u"合计", u"", len(orders),
              len({o["student_id"] for o in orders}),
              fmt_money(sum(float(o["total_points"] or 0) for o in orders)))
    for i, value in enumerate(values, start=1):
        c = ws.cell(row=row, column=i, value=value)
        c.font = Font(name=FONT, size=11, bold=True)
        c.alignment = LEFT if i == 2 else CENTER
        c.border = THIN_BOX
    ws.row_dimensions[row].height = 24
    row += 1

    ws.print_area = "A1:E%d" % (row - 1)
    return ws


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default=str(DB_PATH))
    parser.add_argument("--out", default=None)
    parser.add_argument("--status", default="pending")
    parser.add_argument("--since", default=None)
    parser.add_argument("--class", dest="class_kw", default=None)
    args = parser.parse_args()

    status = args.status
    if status not in STATUS_LABEL:
        raise SystemExit("status must be one of: %s" % ", ".join(sorted(STATUS_LABEL)))

    db_path = Path(args.db)
    if not db_path.exists():
        raise SystemExit("db not found: %s" % db_path)

    out_path = Path(args.out) if args.out else OUT_PATH
    if args.out is None and status != "pending":
        out_path = BASE / "output" / (u"学生兑换订单汇总_%s.xlsx" % STATUS_LABEL[status])

    conn = connect_readonly(db_path)
    try:
        orders = fetch_orders(conn, status, args.since, args.class_kw)
    finally:
        conn.close()

    if not orders:
        raise SystemExit("no orders matched")

    generated = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    status_label = STATUS_LABEL[status]

    wb = Workbook()
    build_order_sheet(wb, status_label, orders, generated)
    build_summary_sheet(wb, orders, generated)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(str(out_path))

    classes = len({o["class_name"] for o in orders})
    students = len({o["student_id"] for o in orders})
    points = sum(float(o["total_points"] or 0) for o in orders)
    print("OK")
    print("  file    : %s" % out_path)
    print("  orders  : %d" % len(orders))
    print("  classes : %d" % classes)
    print("  students: %d" % students)
    print("  points  : %s" % fmt_money(points))


if __name__ == "__main__":
    main()
