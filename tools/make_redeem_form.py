# -*- coding: utf-8 -*-
"""
生成二年级纸质积分兑换单（A4 纵向，一页）。

用法（必须用真 Python，不要用 PATH 里的应用商店壳）：
  "C:\\Users\\admin\\AppData\\Local\\Programs\\Python\\Python37-32\\python.exe" -I tools\\make_redeem_form.py

可选参数：
  --db PATH      指定 points.db
  --out PATH     指定输出 xlsx
  --verify       只回读校验已有 xlsx，不重新生成

设计：
  - 读 products 表里「文具类/糖果类」且积分 <= 50 的在售礼品
  - 空白单：班级、姓名、学号、积分都留空手写
  - 学生填前 4 列，老师填后 2 列（小计/已备）
  - 黑白打印友好，灰度配色，无图片
"""

from __future__ import print_function

import argparse
import os
import sqlite3
import sys
from pathlib import Path
from urllib.parse import quote

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from openpyxl.utils.cell import range_boundaries
from openpyxl.worksheet.page import PageMargins
from openpyxl.worksheet.properties import PageSetupProperties

BASE = Path(__file__).resolve().parent.parent
DB_PATH = BASE / "points.db"
OUT_PATH = BASE / "output" / "二年级积分兑换单.xlsx"
SHEET_NAME = u"兑换单"

FONT = u"微软雅黑"
MAX_POINTS = 50
CATEGORY_ORDER = (u"文具类", u"糖果类")
CN_NUM = (u"一", u"二", u"三", u"四", u"五")

BLACK = "FF000000"
HEADER_FILL = PatternFill(start_color="FFD9D9D9", end_color="FFD9D9D9", fill_type="solid")
CATEGORY_FILL = PatternFill(start_color="FFE7E7E7", end_color="FFE7E7E7", fill_type="solid")
TEACHER_FILL = PatternFill(start_color="FFF2F2F2", end_color="FFF2F2F2", fill_type="solid")

THIN = Side(style="thin", color=BLACK)
MEDIUM = Side(style="medium", color=BLACK)
THIN_BOX = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
MEDIUM_LEFT_BOX = Border(left=MEDIUM, right=THIN, top=THIN, bottom=THIN)

ROW_HEIGHTS = {
    "title": 34,
    "info": 26,
    "note": 36,
    "table_head": 32,
    "category": 18,
    "item": 24,
    "footer": 26,
    "sign": 32,
    "last": 26,
}

COL_WIDTHS = {"A": 8, "B": 31, "C": 14, "D": 12, "E": 12, "F": 12}
MAX_ROW_HEIGHT_SUM = 760
MAX_COL_WIDTH_SUM = 92


def fallback_products():
    """数据库读不到时的内置目录，顺序与当前库一致。"""
    rows = [
        (u"贴纸（单个图案）", u"文具类", 1, u"个图案"),
        (u"可爱小橡皮", u"文具类", 4, u"块"),
        (u"多功能绘画尺子", u"文具类", 8, u"把"),
        (u"文具盲盒", u"文具类", 10, u"个"),
        (u"新青年红色书签", u"文具类", 10, u"张"),
        (u"便利贴（哪吒敖丙款）", u"文具类", 20, u"本"),
        (u"星星条", u"文具类", 20, u"盒"),
        (u"便利贴（中国大学系列）", u"文具类", 20, u"本"),
        (u"便利贴（新青年觉醒年代）", u"文具类", 25, u"本"),
        (u"卡通迷你口袋本", u"文具类", 40, u"本"),
        (u"笔芯", u"文具类", 50, u"支"),
        (u"本子", u"文具类", 50, u"本"),
        (u"香芋糖", u"糖果类", 2, u"颗"),
        (u"陈皮糖", u"糖果类", 5, u"颗"),
        (u"糖果盲盒", u"糖果类", 10, u"颗"),
        (u"瑞士糖", u"糖果类", 15, u"颗"),
        (u"仔仔棒", u"糖果类", 15, u"支"),
        (u"棒棒糖", u"糖果类", 25, u"颗"),
        (u"彩虹糖（小包）", u"糖果类", 50, u"包"),
    ]
    return [
        {"id": i + 1, "name": r[0], "category": r[1], "points": r[2], "unit": r[3]}
        for i, r in enumerate(rows)
    ]


def connect_ro(db_path):
    """只读打开 WAL 数据库，避免服务运行中锁库。"""
    p = Path(db_path).resolve()
    uri = "file:" + quote(p.as_posix(), safe="/:") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=5000")
    con.execute("PRAGMA query_only=ON")
    return con


def connect_rw_query_only(db_path):
    """兜底：普通连接 + query_only，不写业务数据。"""
    p = Path(db_path).resolve()
    con = sqlite3.connect(str(p), timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=5000")
    con.execute("PRAGMA query_only=ON")
    return con


def load_products(db_path):
    placeholders = ", ".join("?" for _ in CATEGORY_ORDER)
    case_sql = " ".join("WHEN ? THEN %d" % i for i in range(len(CATEGORY_ORDER)))
    sql = """
        SELECT id, name, category, points, unit
        FROM products
        WHERE active = 1
          AND category IN (%s)
          AND points <= ?
        ORDER BY CASE category %s ELSE %d END,
                 points, id
    """ % (placeholders, case_sql, len(CATEGORY_ORDER))
    params = tuple(CATEGORY_ORDER) + (MAX_POINTS,) + tuple(CATEGORY_ORDER)

    rows = []
    source = u"points.db"
    try:
        con = connect_ro(db_path)
        try:
            rows = con.execute(sql, params).fetchall()
        finally:
            con.close()
    except Exception as e:
        print(u"只读打开数据库失败（%s），改用可写连接 + query_only 再试..." % e)
        try:
            con = connect_rw_query_only(db_path)
            try:
                rows = con.execute(sql, params).fetchall()
            finally:
                con.close()
        except Exception as e2:
            print(u"读取数据库失败：%s" % e2)
            rows = []

    products = []
    for r in rows:
        p = dict(r)
        try:
            points = float(p.get("points") or 0)
        except Exception:
            continue
        if p.get("category") not in CATEGORY_ORDER or points > MAX_POINTS:
            continue
        p["points"] = points
        products.append(p)

    if not products:
        print(u"警告：数据库里没有符合条件的礼品，改用内置目录。")
        return fallback_products(), u"内置目录"
    return products, source


def fmt_points(v):
    v = float(v)
    if abs(v - round(v)) < 1e-9:
        return str(int(round(v)))
    return ("%.2f" % v).rstrip("0").rstrip(".")


def price_text(p):
    unit = (p.get("unit") or u"").strip()
    if unit:
        return u"%s分/%s" % (fmt_points(p["points"]), unit)
    return u"%s分" % fmt_points(p["points"])


def group_sections(products):
    sections = []
    for cat in CATEGORY_ORDER:
        items = [p for p in products if p.get("category") == cat]
        items.sort(key=lambda p: (float(p["points"]), int(p.get("id") or 0)))
        if items:
            sections.append((cat, items))
    return sections


def build_layout(sections):
    layout = {"header_row": 5, "body_start": 6}
    rows = []
    r = 6
    for idx, (cat, items) in enumerate(sections):
        cat_row = r
        r += 1
        item_rows = list(range(r, r + len(items)))
        r += len(items)
        rows.append({
            "index": idx,
            "category": cat,
            "title": CN_NUM[idx] + u"、" + cat if idx < len(CN_NUM) else cat,
            "cat_row": cat_row,
            "item_rows": item_rows,
        })
    layout["sections"] = rows
    layout["footer_row"] = r
    layout["sign_row"] = r + 1
    layout["last_row"] = r + 2
    return layout


def make_font(size=10.5, bold=False):
    return Font(name=FONT, size=size, bold=bold)


def make_align(horizontal="center", vertical="center", wrap_text=False, indent=0):
    return Alignment(horizontal=horizontal, vertical=vertical, wrap_text=wrap_text, indent=indent)


def style_range(ws, ref, font_obj=None, fill=None, alignment=None, border=None):
    """合并单元格的边框必须逐格设置，否则外框会缺。"""
    min_col, min_row, max_col, max_row = range_boundaries(ref)
    for r in range(min_row, max_row + 1):
        for c in range(min_col, max_col + 1):
            cell = ws.cell(row=r, column=c)
            if font_obj is not None:
                cell.font = font_obj
            if fill is not None:
                cell.fill = fill
            if alignment is not None:
                cell.alignment = alignment
            if border is not None:
                cell.border = border


def merge_block(ws, r1, c1, r2, c2, value, font_obj, fill=None, alignment=None, border=None):
    if (r1, c1) != (r2, c2):
        ws.merge_cells(start_row=r1, start_column=c1, end_row=r2, end_column=c2)
    ws.cell(row=r1, column=c1).value = value
    ref = u"%s%d:%s%d" % (get_column_letter(c1), r1, get_column_letter(c2), r2)
    style_range(ws, ref, font_obj=font_obj, fill=fill, alignment=alignment, border=border)


def setup_page(ws, last_row):
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.page_setup.orientation = "portrait"
    ws.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=True)
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 1
    ws.page_setup.scale = None
    ws.page_margins = PageMargins(
        left=0.4, right=0.4, top=0.5, bottom=0.5, header=0.2, footer=0.2
    )
    ws.print_area = u"A1:F%d" % last_row
    ws.print_options.horizontalCentered = True
    ws.sheet_view.showGridLines = False


def write_header(ws):
    # 标题
    merge_block(
        ws, 1, 1, 1, 6, u"站前小学 · 二年级积分兑换单",
        make_font(20, True), alignment=make_align("center", "center"),
    )
    ws.row_dimensions[1].height = ROW_HEIGHTS["title"]

    # 学生信息
    merge_block(ws, 2, 1, 2, 2, u"班级：二（　）班", make_font(11, True),
                alignment=make_align("left", "center", indent=1))
    merge_block(ws, 2, 3, 2, 4, u"姓名：________________", make_font(11),
                alignment=make_align("left", "center", indent=1))
    merge_block(ws, 2, 5, 2, 6, u"学号：____________", make_font(11),
                alignment=make_align("left", "center", indent=1))
    ws.row_dimensions[2].height = ROW_HEIGHTS["info"]

    merge_block(ws, 3, 1, 3, 3, u"我的积分：________________ 分", make_font(11),
                alignment=make_align("left", "center", indent=1))
    merge_block(ws, 3, 4, 3, 6, u"填表日期：______年____月____日", make_font(11),
                alignment=make_align("left", "center", indent=1))
    ws.row_dimensions[3].height = ROW_HEIGHTS["info"]

    # 填写说明
    note = (u"填写说明：1. 想换的礼品在“选”栏打√，“数量”栏写清楚要几个。\n"
            u"2. 积分不够可以攒着下次换。3. “小计”“已备”两栏由老师填写。")
    merge_block(ws, 4, 1, 4, 6, note, make_font(9.5),
                alignment=make_align("left", "center", wrap_text=True, indent=1))
    ws.row_dimensions[4].height = ROW_HEIGHTS["note"]


def write_table_header(ws):
    headers = [
        u"选\n（打√）",
        u"礼品名称",
        u"积分/单位",
        u"数量\n（学生填）",
        u"小计\n（老师填）",
        u"已备\n（老师打√）",
    ]
    for c, text in enumerate(headers, 1):
        cell = ws.cell(row=5, column=c)
        cell.value = text
        cell.font = make_font(10.5, True)
        cell.fill = HEADER_FILL
        cell.alignment = make_align("center", "center", wrap_text=True)
        cell.border = MEDIUM_LEFT_BOX if c == 5 else THIN_BOX
    ws.row_dimensions[5].height = ROW_HEIGHTS["table_head"]


def write_body(ws, sections, layout):
    for sec in layout["sections"]:
        cat_row = sec["cat_row"]
        merge_block(
            ws, cat_row, 1, cat_row, 6, sec["title"], make_font(10.5, True),
            fill=CATEGORY_FILL, alignment=make_align("left", "center", indent=1),
            border=THIN_BOX,
        )
        ws.row_dimensions[cat_row].height = ROW_HEIGHTS["category"]

        for item, row in zip(sections[sec["index"]][1], sec["item_rows"]):
            values = [
                u"□",
                item.get("name") or u"",
                price_text(item),
                None,
                None,
                u"□",
            ]
            for c, val in enumerate(values, 1):
                cell = ws.cell(row=row, column=c)
                if val is not None:
                    cell.value = val
                cell.font = make_font(10.5)
                cell.alignment = make_align(
                    "left" if c == 2 else "center", "center", indent=1 if c == 2 else 0
                )
                if c in (5, 6):
                    cell.fill = TEACHER_FILL
                cell.border = MEDIUM_LEFT_BOX if c == 5 else THIN_BOX
            ws.row_dimensions[row].height = ROW_HEIGHTS["item"]


def write_footer(ws, layout):
    f = layout["footer_row"]
    merge_block(ws, f, 1, f, 2, u"合计积分：____________ 分", make_font(10),
                alignment=make_align("left", "center", indent=1), border=THIN_BOX)
    merge_block(ws, f, 3, f, 4, u"剩余积分：____________ 分", make_font(10),
                alignment=make_align("left", "center", indent=1), border=THIN_BOX)
    merge_block(ws, f, 5, f, 6, u"发放日期：______年__月__日", make_font(10),
                alignment=make_align("left", "center", indent=1), border=THIN_BOX)
    ws.row_dimensions[f].height = ROW_HEIGHTS["footer"]

    s = layout["sign_row"]
    merge_block(ws, s, 1, s, 3, u"学生签名：____________________", make_font(11),
                alignment=make_align("left", "center", indent=1), border=THIN_BOX)
    merge_block(ws, s, 4, s, 6, u"老师签名：____________________", make_font(11),
                alignment=make_align("left", "center", indent=1), border=THIN_BOX)
    ws.row_dimensions[s].height = ROW_HEIGHTS["sign"]

    l = layout["last_row"]
    merge_block(
        ws, l, 1, l, 6,
        u"□ 已全部发放（老师核对后勾选）        备注：________________________",
        make_font(10), alignment=make_align("left", "center", indent=1), border=THIN_BOX,
    )
    ws.row_dimensions[l].height = ROW_HEIGHTS["last"]


def build_workbook(sections, layout):
    wb = Workbook()
    ws = wb.active
    ws.title = SHEET_NAME

    for col, width in COL_WIDTHS.items():
        ws.column_dimensions[col].width = width

    write_header(ws)
    write_table_header(ws)
    write_body(ws, sections, layout)
    write_footer(ws, layout)
    setup_page(ws, layout["last_row"])

    wb.properties.title = u"二年级积分兑换单"
    wb.properties.creator = u"班级积分系统"
    return wb


def save_atomic(wb, out_path):
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_name(out_path.stem + ".tmp.xlsx")
    wb.save(str(tmp))
    try:
        os.replace(str(tmp), str(out_path))
    except Exception:
        try:
            if tmp.exists():
                tmp.unlink()
        except Exception:
            pass
        raise


def _rgb_is_gray(rgb):
    if not isinstance(rgb, str) or len(rgb) < 6:
        return True
    h = rgb[-6:]
    try:
        return int(h[0:2], 16) == int(h[2:4], 16) == int(h[4:6], 16)
    except Exception:
        return True


def verify_output(out_path, sections, layout):
    errors = []
    out_path = Path(out_path)

    def check(cond, msg):
        if not cond:
            errors.append(msg)

    check(out_path.exists(), u"文件不存在：%s" % out_path)
    if not out_path.exists():
        _print_errors(errors)
        return False
    check(out_path.stat().st_size > 5000, u"文件太小，可能没写完整")

    wb = load_workbook(str(out_path))
    check(wb.sheetnames == [SHEET_NAME], u"工作表名不是 [%s]：%s" % (SHEET_NAME, wb.sheetnames))
    ws = wb[SHEET_NAME] if SHEET_NAME in wb.sheetnames else wb.active

    last_row = layout["last_row"]
    check(ws.max_row == last_row, u"max_row=%s，期望 %s" % (ws.max_row, last_row))
    check(ws.max_column == 6, u"max_column=%s，期望 6" % ws.max_column)

    # 页面设置
    check(ws.page_setup.paperSize == 9, u"纸张不是 A4（paperSize=%s）" % ws.page_setup.paperSize)
    check(ws.page_setup.orientation == "portrait", u"方向不是纵向：%s" % ws.page_setup.orientation)
    psp = ws.sheet_properties.pageSetUpPr
    check(psp is not None and psp.fitToPage is True, u"fitToPage 未开启")
    check(ws.page_setup.fitToWidth == 1, u"fitToWidth=%s" % ws.page_setup.fitToWidth)
    check(ws.page_setup.fitToHeight == 1, u"fitToHeight=%s" % ws.page_setup.fitToHeight)
    check(ws.page_setup.scale is None, u"scale 应为 None，实际 %s" % ws.page_setup.scale)
    pa = str(ws.print_area)
    check(pa.endswith("$A$1:$F$%d" % last_row), u"打印区域不对：%s" % pa)
    check(ws.print_options.horizontalCentered is True, u"未设置水平居中")
    check(ws.sheet_view.showGridLines is False, u"网格线未关闭")
    check(abs(ws.page_margins.left - 0.4) < 1e-6, u"左边距不对：%s" % ws.page_margins.left)
    check(abs(ws.page_margins.right - 0.4) < 1e-6, u"右边距不对：%s" % ws.page_margins.right)
    check(abs(ws.page_margins.top - 0.5) < 1e-6, u"上边距不对：%s" % ws.page_margins.top)
    check(abs(ws.page_margins.bottom - 0.5) < 1e-6, u"下边距不对：%s" % ws.page_margins.bottom)

    # 合并区域
    expected_merges = {
        "A1:F1", "A2:B2", "C2:D2", "E2:F2", "A3:C3", "D3:F3", "A4:F4",
    }
    for sec in layout["sections"]:
        expected_merges.add("A%d:F%d" % (sec["cat_row"], sec["cat_row"]))
    f = layout["footer_row"]
    expected_merges.update({
        "A%d:B%d" % (f, f), "C%d:D%d" % (f, f), "E%d:F%d" % (f, f),
    })
    s = layout["sign_row"]
    expected_merges.update({"A%d:C%d" % (s, s), "D%d:F%d" % (s, s)})
    l = layout["last_row"]
    expected_merges.add("A%d:F%d" % (l, l))
    actual_merges = set(str(m) for m in ws.merged_cells.ranges)
    check(actual_merges == expected_merges,
          u"合并区域不一致：多 %s，少 %s" % (
              sorted(actual_merges - expected_merges),
              sorted(expected_merges - actual_merges)))

    # 内容
    check(ws["A1"].value == u"站前小学 · 二年级积分兑换单",
          u"标题不对：%r" % ws["A1"].value)
    for sec in layout["sections"]:
        check(ws.cell(row=sec["cat_row"], column=1).value == sec["title"],
              u"类别行 %d 不对：%r" % (sec["cat_row"], ws.cell(row=sec["cat_row"], column=1).value))
        items = sections[sec["index"]][1]
        for item, row in zip(items, sec["item_rows"]):
            name = ws.cell(row=row, column=2).value
            price = ws.cell(row=row, column=3).value
            check(name == (item.get("name") or u""),
                  u"第 %d 行礼品名不对：%r != %r" % (row, name, item.get("name")))
            check(price == price_text(item),
                  u"第 %d 行积分/单位不对：%r != %r" % (row, price, price_text(item)))
            check(ws.cell(row=row, column=1).value == u"□", u"第 %d 行选栏不是□" % row)
            check(ws.cell(row=row, column=6).value == u"□", u"第 %d 行已备栏不是□" % row)

    check(u"合计积分" in (ws.cell(row=f, column=1).value or u""), u"页脚缺合计积分")
    check(u"剩余积分" in (ws.cell(row=f, column=3).value or u""), u"页脚缺剩余积分")
    check(u"发放日期" in (ws.cell(row=f, column=5).value or u""), u"页脚缺发放日期")
    check(u"学生签名" in (ws.cell(row=s, column=1).value or u""), u"页脚缺学生签名")
    check(u"老师签名" in (ws.cell(row=s, column=4).value or u""), u"页脚缺老师签名")
    last_val = ws.cell(row=l, column=1).value or u""
    check(last_val.startswith(u"□") and u"已全部发放" in last_val, u"页脚缺已全部发放勾选")

    # 样式
    check(ws["A1"].font.name == FONT, u"标题字体不是%s：%s" % (FONT, ws["A1"].font.name))
    check(ws["A1"].font.sz == 20, u"标题字号不是20：%s" % ws["A1"].font.sz)
    check(ws["A1"].font.bold is True, u"标题不是粗体")
    check(ws.cell(row=5, column=1).fill.fgColor.rgb == "FFD9D9D9", u"表头填充不对")
    for sec in layout["sections"]:
        check(ws.cell(row=sec["cat_row"], column=1).fill.fgColor.rgb == "FFE7E7E7",
              u"类别行填充不对（第 %d 行）" % sec["cat_row"])
        for row in sec["item_rows"]:
            check(ws.cell(row=row, column=5).fill.fgColor.rgb == "FFF2F2F2",
                  u"老师列填充不对（第 %d 行）" % row)
            check(ws.cell(row=row, column=5).border.left.style == "medium",
                  u"第 %d 行 D/E 之间不是粗线" % row)
    check(ws.cell(row=5, column=1).border.left.style == "thin", u"表头左边框不是细线")
    check(ws.cell(row=5, column=6).border.right.style == "thin", u"表头右边框不是细线")
    for sec in layout["sections"]:
        check(ws.cell(row=sec["cat_row"], column=6).border.right.style == "thin",
              u"类别行右边框缺失（第 %d 行）" % sec["cat_row"])

    # 灰度检查
    for row in ws.iter_rows(min_row=1, max_row=last_row, min_col=1, max_col=6):
        for cell in row:
            if cell.fill is not None and cell.fill.fill_type == "solid":
                check(_rgb_is_gray(cell.fill.fgColor.rgb),
                      u"出现非灰度填充：%s %s" % (cell.coordinate, cell.fill.fgColor.rgb))

    # 尺寸
    total_h = 0.0
    for r in range(1, last_row + 1):
        h = ws.row_dimensions[r].height
        if h is not None:
            total_h += float(h)
    check(total_h <= MAX_ROW_HEIGHT_SUM,
          u"行高合计 %.1fpt 超过 %dpt，可能一页放不下" % (total_h, MAX_ROW_HEIGHT_SUM))
    total_w = 0.0
    for c in range(1, 7):
        w = ws.column_dimensions[get_column_letter(c)].width
        if w is not None:
            total_w += float(w)
    check(total_w <= MAX_COL_WIDTH_SUM,
          u"列宽合计 %.1f 字符超过 %d" % (total_w, MAX_COL_WIDTH_SUM))

    check(len(ws._images) == 0, u"不应有图片")
    check(len(ws._charts) == 0, u"不应有图表")

    _print_errors(errors)
    return not errors


def _print_errors(errors):
    if errors:
        print(u"验收发现 %d 个问题：" % len(errors))
        for e in errors:
            print(u"  - " + e)
    else:
        print(u"验收通过：结构、页面设置、内容、样式、灰度、尺寸均符合预期。")


def main():
    parser = argparse.ArgumentParser(description=u"生成二年级纸质积分兑换单")
    parser.add_argument("--db", default=str(DB_PATH), help=u"points.db 路径")
    parser.add_argument("--out", default=str(OUT_PATH), help=u"输出 xlsx 路径")
    parser.add_argument("--verify", action="store_true", help=u"只回读校验，不生成")
    args = parser.parse_args()

    products, source = load_products(args.db)
    sections = group_sections(products)
    if not sections:
        print(u"错误：没有可打印的礼品。")
        return 1
    layout = build_layout(sections)

    if args.verify:
        ok = verify_output(args.out, sections, layout)
        return 0 if ok else 1

    wb = build_workbook(sections, layout)
    out = Path(args.out)
    try:
        save_atomic(wb, out)
    except Exception as e:
        winerr = getattr(e, "winerror", None)
        errno = getattr(e, "errno", None)
        if isinstance(e, PermissionError) or winerr == 32 or errno in (13, 32):
            print(u"保存失败：文件可能正在 Excel/WPS 中打开，请先关闭后重试。")
        else:
            print(u"保存失败：%s" % e)
        return 1

    total_items = sum(len(items) for _, items in sections)
    print(u"已生成：%s" % out)
    print(u"礼品来源：%s，共 %d 项" % (source, total_items))
    if total_items > 22:
        print(u"警告：礼品超过 22 项，打印时可能自动缩小，请先看打印预览。")

    ok = verify_output(out, sections, layout)
    if ok:
        print(u"请用 Excel/WPS 打开，先打印预览确认是 1 页 A4。")
        return 0
    print(u"结构验收失败，请检查上面的问题。")
    return 1


if __name__ == "__main__":
    sys.exit(main())
