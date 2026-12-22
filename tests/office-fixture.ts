import { execFileSync } from 'node:child_process'
import type { AnswerFile } from '@linker/contracts'

// Every run checks the OOXML style records using the server's standard Python.
// Set LINKER_OPENPYXL_PYTHON to also load the actual download with -W error.
export function verifyWorkbook(bytes: Buffer, expected: AnswerFile) {
  if (!('sheets' in expected)) throw Error('Expected workbook')
  const python = process.env.LINKER_OPENPYXL_PYTHON
  execFileSync(
    python || '/usr/bin/python3',
    [
      '-I',
      '-B',
      '-W',
      'error',
      '-c',
      `
import io,json,sys,zipfile,xml.etree.ElementTree as ET
data = sys.stdin.buffer.read()
with zipfile.ZipFile(io.BytesIO(data)) as z:
    styles = ET.fromstring(z.read('xl/styles.xml'))
names = [el.tag.split('}')[-1] for el in styles]
assert names.index('cellStyleXfs') < names.index('cellXfs') < names.index('cellStyles')
base, named = styles.find('{*}cellStyleXfs'), styles.find('{*}cellStyles')
assert len(base) == len(named) == int(base.get('count')) == int(named.get('count')) == 1
assert all(base[0].get(k) == '0' for k in ('numFmtId','fontId','fillId','borderId'))
assert named[0].get('name') == 'Normal' and named[0].get('xfId') == named[0].get('builtinId') == '0'
if sys.argv[1]:
    import openpyxl
    book = openpyxl.load_workbook(io.BytesIO(data))
    sheets = json.loads(sys.argv[1])
    assert book.named_styles == ['Normal']
    assert book.sheetnames == [s['name'] for s in sheets]
    for tab, expected in zip(book, sheets):
        assert [list(r) for r in tab.values] == expected['rows']
        assert not any(cell.data_type == 'f' for row in tab for cell in row)
        assert tab.freeze_panes == 'A2' and tab.column_dimensions['A'].width >= 12
        header = tab['A1']
        assert header.font.bold and header.alignment.wrap_text
        assert header.fill.fgColor.rgb == 'FF18354B' and tab.row_dimensions[1].height == 24
    book.close()
`,
      python ? JSON.stringify(expected.sheets) : '',
    ],
    { input: bytes },
  )
}

// Match the server's Python runtime. No local documents or Office installation needed.
export function workbook(extended = false) {
  return execFileSync('/usr/bin/python3', [
    '-I',
    '-B',
    '-c',
    `
import sys,zipfile
rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
xml = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
types = "application/vnd.openxmlformats-officedocument.spreadsheetml"
extended = sys.argv[1] == "true"
tabs = [(1, '初次', 94), (2, '复核', 92)]
if extended:
    tabs.insert(1, (3, '内部', 999))
def state(i):
    return "hidden" if i == 3 else "visible"
def links(rows):
    return '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + ''.join(f'<Relationship Id="s{i}" Type="{rel}/{kind}" Target="{target}"/>' for i,kind,target in rows) + '</Relationships>'
with zipfile.ZipFile(sys.stdout.buffer, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('_rels/.rels',links([(1,'officeDocument','xl/workbook.xml')]))
    z.writestr('xl/_rels/workbook.xml.rels',links([(i,'worksheet',f'worksheets/sheet{i}.xml') for i,_,_ in tabs]))
    z.writestr('[Content_Types].xml', f'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="{types}.sheet.main+xml"/>' + ''.join(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="{types}.worksheet+xml"/>' for i,_,_ in tabs) + '</Types>')
    z.writestr('xl/workbook.xml',f'<workbook xmlns="{xml}" xmlns:r="{rel}"><sheets>' + ''.join(f'<sheet name="{name}" sheetId="{i}" r:id="s{i}" state="{state(i)}"/>' for i,name,_ in tabs) + '</sheets></workbook>')
    for i,name,n in tabs:
        data = f'<row r="1"><c r="A1" t="inlineStr"><is><t>{name}样本</t></is></c><c r="B1"><v>{n}</v></c></row>'
        cols = merges = ""
        if extended and i == 2:
            cols = '<cols><col min="2" max="2" hidden="1"/></cols>'
            data += '<row r="2" hidden="1"><c r="A2"><v>1111</v></c></row>'
            data += '<row r="3"><c r="A3"><v>42</v></c><c r="E3"><f>3+4</f></c></row>'
            data += '<row r="51"><c r="Z51"><v>9999</v></c><c r="AA51"><f>46+46</f><v>92</v></c></row>'
            data += '<row r="300"><c r="A300"><v>9998</v></c></row>'
            merges = '<mergeCells count="1"><mergeCell ref="A3:D4"/></mergeCells>'
        z.writestr(f'xl/worksheets/sheet{i}.xml',f'<worksheet xmlns="{xml}">{cols}<sheetData>{data}</sheetData>{merges}</worksheet>')
`,
    String(extended),
  ])
}
