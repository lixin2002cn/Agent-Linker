"""Bounded, one-request Office Open XML reader. Input and result use pipes only."""
import ctypes
import errno
import io
import json
import os
import posixpath
import re
import resource
import stat
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import unquote
from xml.etree import ElementTree as ET

MIB = 1024 * 1024
ROOT = Path.cwd()
REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
MAIN = {"docx": "word/document.xml", "pptx": "ppt/presentation.xml", "xlsx": "xl/workbook.xml"}
FILTER = {"docx": "writer", "pptx": "impress", "xlsx": "calc"}
MAX_DIMENSION = 200
MAX_SHEETS = 256


class TooLarge(Exception):
    pass


def require(condition):
    if not condition:
        raise ValueError()


def bounded(condition):
    if not condition:
        raise TooLarge()


def limit(which, value):
    hard = resource.getrlimit(which)[1]
    if hard != resource.RLIM_INFINITY:
        value = min(value, hard)
    resource.setrlimit(which, (value, value))


def limits():
    os.umask(0o077)
    limit(resource.RLIMIT_CORE, 0)
    limit(resource.RLIMIT_CPU, 18)
    limit(resource.RLIMIT_FSIZE, 32 * MIB)
    limit(resource.RLIMIT_NOFILE, 256)
    if sys.platform == "linux":
        limit(resource.RLIMIT_AS, 1536 * MIB)


# The converter never sees environment secrets or project files. Kernels with
# Landlock ABI 3+ can enforce this without privileged user/mount namespaces.
RUNTIME = [
    "/usr/bin", "/usr/lib", "/usr/lib64", "/usr/libexec", "/usr/share",
    "/bin", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/fonts", "/etc/libreoffice",
    "/etc/localtime", "/etc/passwd", "/etc/group", "/etc/nsswitch.conf",
    "/var/cache/fontconfig",
]


def landlock():
    if os.uname().machine not in ("x86_64", "aarch64"):
        return False
    libc = ctypes.CDLL(None, use_errno=True)
    # landlock_create_ruleset, landlock_add_rule, landlock_restrict_self
    if libc.syscall(444, 0, 0, 1) < 3:
        return False
    execute, write, read, listdir = 1, 2, 4, 8
    handled = (1 << 15) - 1  # ABI 3 filesystem access rights, through TRUNCATE.
    ruleset = libc.syscall(444, struct.pack("=Q", handled), 8, 0)
    if ruleset < 0:
        raise OSError()

    def allow(name, rights):
        if not os.path.exists(name):
            return
        fd = os.open(name, os.O_PATH | os.O_CLOEXEC)
        try:
            if not os.path.isdir(name):
                rights &= ~listdir
            if libc.syscall(445, ruleset, 1, struct.pack("=Qi", rights, fd), 0):
                raise OSError()
        finally:
            os.close(fd)

    try:
        for path in set(map(os.path.realpath, RUNTIME)):
            allow(path, read | listdir | execute)
        allow("/dev/urandom", read)
        allow("/dev/random", read)
        allow("/dev/null", read | write | (1 << 14))
        allow(ROOT, handled & ~execute)
        if libc.prctl(38, 1, 0, 0, 0) or libc.syscall(446, ruleset, 0):
            raise OSError()
    finally:
        os.close(ruleset)
    return True


def restrict_syscalls(output=None):
    # Use the distro's libseccomp directly. The isolated interpreter does not
    # load modules from site directories supplied by the invoking service.
    class Comparison(ctypes.Structure):
        _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_int),
                    ("datum_a", ctypes.c_uint64), ("datum_b", ctypes.c_uint64)]

    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.restype = None
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_export_bpf.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_rule_add_array.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int,
                                          ctypes.c_uint, ctypes.POINTER(Comparison)]
    allow, denied = 0x7fff0000, 0x00050000 | errno.EPERM
    ne, eq = 1, 4  # SCMP_CMP_NE, SCMP_CMP_EQ
    policy = lib.seccomp_init(allow)
    if not policy:
        raise OSError()

    def block(name, comparison=None):
        number = lib.seccomp_syscall_resolve_name(name.encode("ascii"))
        test = ctypes.byref(comparison) if comparison is not None else None
        if number < 0 or lib.seccomp_rule_add_array(policy, denied, number, int(test is not None), test):
            raise OSError()

    try:
        # Local socket pairs are needed for LibreOffice IPC. No outgoing
        # connections (including host services on local sockets) are permitted.
        block("socket", Comparison(0, ne, 1, 0))
        for name in ("connect", "ptrace", "process_vm_readv", "process_vm_writev",
                     "pidfd_getfd", "io_uring_setup"):
            block(name)
        if output is None:
            # Force named pipes into OSL_SOCKET_PATH on hosts where Landlock
            # blocks writes to /tmp but allows W_OK probes to succeed.
            probes = [("faccessat", 2), ("faccessat2", 2)]
            if os.uname().machine == "x86_64":
                probes.append(("access", 1))
            for name, index in probes:
                block(name, Comparison(index, eq, os.W_OK, 0))
            if lib.seccomp_load(policy):
                raise OSError()
        elif lib.seccomp_export_bpf(policy, output.fileno()):
            raise OSError()
    finally:
        lib.seccomp_release(policy)


def isolate(args):
    if sys.platform != "linux" or os.geteuid() == 0:
        raise OSError()
    quiet = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if landlock():
        limit(resource.RLIMIT_NPROC, 96)
        restrict_syscalls()
        subprocess.run(args, check=True, **quiet)
        return
    # RLIMIT_NPROC counts all tasks of the same UID. On older multi-user
    # hosts apply the same limit inside a fresh user namespace, before exec.
    command = ["/usr/bin/bwrap", "--die-with-parent", "--unshare-all", "--unshare-user",
               "--cap-drop", "ALL", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"]
    for path in RUNTIME:
        if os.path.exists(path):
            command.extend(["--ro-bind", path, path])
    hard = resource.getrlimit(resource.RLIMIT_NPROC)[1]
    count = 96 if hard == resource.RLIM_INFINITY else min(96, hard)
    # bwrap needs NETLINK_ROUTE to set up its private loopback. Pass the
    # filter to bwrap so it is installed after setup and before the first exec.
    with tempfile.TemporaryFile(dir=ROOT) as policy:
        restrict_syscalls(policy)
        policy.seek(0)
        command.extend(["--bind", str(ROOT), str(ROOT), "--chdir", str(ROOT),
                        "--seccomp", str(policy.fileno()),
                        "/usr/bin/prlimit", f"--nproc={count}:{count}"])
        subprocess.run(command + args, check=True, pass_fds=(policy.fileno(),), **quiet)


def xml(data):
    # Restrict all XML passed to either reader to one encoding. No DTDs,
    # entity definitions, or external inclusion instructions.
    text = data.decode("utf-8-sig")
    require("\0" not in text and not re.search(r"<!\s*(?:DOCTYPE|ENTITY)", text, re.I))
    declaration = re.match(r"""<\?xml\s[^?]*encoding\s*=\s*['"]([^'"]+)""", text, re.I)
    require(not declaration or declaration[1].lower() in ("utf-8", "utf8"))
    return ET.fromstring(text)


def local(node):
    return node.tag.rsplit("}", 1)[-1]


def relationships(path, data, assets=None):
    root = xml(data)
    require(local(root) == "Relationships")
    base = posixpath.dirname(posixpath.dirname(path))
    targets = {}
    for rel in root:
        kind = rel.get("Type", "").rsplit("/", 1)[-1].lower()
        require(kind not in {"oleobject", "vbaproject", "activexcontrol", "attachedtemplate",
                             "externallink", "externallinkpath", "afchunk", "control"})
        if rel.get("TargetMode", "Internal") != "Internal":
            # Hyperlinks have no media to fetch. A linked image/object
            # would make a local rendering incomplete, so fail closed.
            require(kind == "hyperlink")
            continue
        target = unquote(rel.attrib["Target"])
        require(not target.startswith("//") and not re.search(r"[:\\\x00]", target))
        name = posixpath.normpath(posixpath.join(base, target)).lstrip("/")
        require(name != ".." and not name.startswith("../") and rel.attrib["Id"] not in targets)
        if assets is not None and kind in ("image", "chart", "slide", "diagramdata"):
            assets.add(name)
        targets[rel.attrib["Id"]] = name
    return targets


def package(kind, agent):
    raw = sys.stdin.buffer.read(4 * MIB + 1)
    bounded(len(raw) <= 4 * MIB)
    require(raw.startswith(b"PK\x03\x04"))
    parts, names, assets, size = {}, set(), set(), 0
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        bounded(len(archive.infolist()) <= 2048)
        for item in archive.infolist():
            name = item.filename
            require(name == item.orig_filename and len(name) <= 512)
            require(not name.startswith("/") and not re.search(r"[:\\\x00]", name))
            require(posixpath.normpath(name) == name.rstrip("/") and ".." not in name.split("/"))
            require(not stat.S_ISLNK(item.external_attr >> 16) and not item.flag_bits & 1)
            require(item.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))
            if item.is_dir():
                continue
            lower = name.casefold()
            require(lower not in names and not re.search(r"vba|activex|oleobject|customui|macrosheet", lower))
            names.add(lower)
            size += item.file_size
            bounded(size <= 32 * MIB and item.file_size <= 16 * MIB)
            if "/embeddings/" in lower:
                # Office embeds the original workbook behind a chart. Use
                # only its inline chart cache, never load the nested package.
                require(lower.endswith(".xlsx") and kind != "xlsx")
                continue
            if re.fullmatch(r"(?:word|xl|ppt)/printersettings/printersettings\d+\.bin", lower):
                # A machine-specific print driver blob is not page content.
                continue
            data = archive.read(item)
            if lower.endswith(".rels"):
                relationships(name, data, assets)
            elif lower.endswith((".xml", ".vml", ".svg")):
                root = xml(data)
                if kind != "xlsx" and local(root) == "chartSpace" and root.find("{*}externalData") is not None:
                    require(any(local(n) in ("numCache", "numLit") for n in root.iter()))
                if kind == "docx" and lower.startswith("word/"):
                    # Word can express imports as field instructions instead
                    # of OOXML relationships. Runs may split the field name.
                    fields = [node.text or "" for node in root.iter() if local(node) == "instrText"]
                    fields += [value for n in root.iter() if local(n) == "fldSimple"
                               for key, value in n.items() if key.endswith("}instr")]
                    require(not re.search(r"\b(?:DDE(?:AUTO)?|INCLUDETEXT|INCLUDEPICTURE|DATABASE|LINK)\b",
                                          "".join(fields), re.I))
                if agent and kind == "docx" and lower.startswith("word/"):
                    # Revisions and hidden runs are ambiguous even after PDF export.
                    require(not any(local(n) in {"del", "ins", "moveFrom", "moveTo", "vanish",
                                                  "webHidden", "specVanish"} for n in root.iter()))
                if agent and kind == "pptx" and lower.startswith("ppt/slides/"):
                    require(root.get("show", "1") not in ("0", "false"))
                    require(not any(n.get("hidden") in ("1", "true") for n in root.iter()))
            else:
                require(lower.endswith((".png", ".jpg", ".jpeg", ".gif", ".tif", ".tiff", ".webp",
                                        ".bmp", ".emf", ".wmf", ".odttf", ".fntdata", ".ico")))
            parts[name] = data
    types = parts["[Content_Types].xml"].lower()
    require(assets.issubset(parts))
    require(not re.search(b"macroenabled|vbaproject|activex|oleobject", types))
    root_rels = parts["_rels/.rels"]
    targets = relationships("_rels/.rels", root_rels)
    documents = [targets[r.attrib["Id"]] for r in xml(root_rels)
                 if r.attrib["Type"].endswith("/officeDocument")]
    require(documents == [MAIN[kind]])
    require(MAIN[kind] in parts)
    return parts


def letter(index):
    result = ""
    while index:
        index, off = divmod(index - 1, 26)
        result = chr(65 + off) + result
    return result


def coordinate(value):
    match = re.fullmatch(r"([A-Z]{1,3})([1-9]\d{0,6})", value)
    require(match)
    col = 0
    for char in match[1]:
        col = col * 26 + ord(char) - 64
    row = int(match[2])
    require(col <= 16384 and row <= 1048576)
    return row, col


def workbook(parts):
    root = xml(parts["xl/workbook.xml"])
    path = "xl/_rels/workbook.xml.rels"
    targets = relationships(path, parts[path])
    tabs = root.findall("{*}sheets/{*}sheet")
    bounded(len(tabs) <= MAX_SHEETS)
    visible = [(tab.attrib["name"], targets[tab.attrib[REL]]) for tab in tabs
               if tab.get("state", "visible") == "visible"]
    require(visible and all(path.startswith("xl/worksheets/") for _, path in visible))
    return visible, len(tabs) != len(visible)


def rich_text(node):
    # Exclude phonetic guides and metadata, which can contain duplicate text.
    if node is None:
        return ""
    return "".join(t.text or "" for t in node.findall("{*}t") + node.findall("{*}r/{*}t"))


def read_cell(cell, strings):
    value = cell.findtext("{*}v", "")
    kind = cell.get("t")
    if kind == "inlineStr":
        return rich_text(cell.find("{*}is"))
    if kind == "s":
        index = int(value)
        require(0 <= index < len(strings))
        return strings[index]
    if kind == "b":
        require(value in ("0", "1"))
        return "TRUE" if value == "1" else "FALSE"
    return value


def hidden(node):
    return node.get("hidden") in ("1", "true") or any(
        float(node.get(key, "1")) <= 0 for key in ("width", "ht"))


def hidden_styles(parts):
    if "xl/styles.xml" not in parts:
        return set()
    styles = xml(parts["xl/styles.xml"])
    masked = {n.get("numFmtId") for n in styles.findall("{*}numFmts/{*}numFmt")
              if re.fullmatch(r"(?:\s*;){3}\s*", n.get("formatCode", ""))}
    return {i for i, xf in enumerate(styles.findall("{*}cellXfs/{*}xf"))
            if xf.get("numFmtId") in masked}


def sheet(data, strings, masked, agent):
    root = xml(data)
    require(local(root) == "worksheet")
    hidden_cols, hidden_rows = set(), set()
    rows = root.findall("{*}sheetData/{*}row")
    cols = root.findall("{*}cols/{*}col")
    bounded(len(cols) <= 16384 and len(rows) <= 100000)
    for col in cols:
        if hidden(col):
            first, last = int(col.attrib["min"]), int(col.attrib["max"])
            require(1 <= first <= last <= 16384)
            hidden_cols.update(range(first, last + 1))
    first_cols = set()
    if not agent:
        for col in range(1, 16385):
            if col not in hidden_cols:
                first_cols.add(col)
                if len(first_cols) == MAX_DIMENSION:
                    break
    # Default-hidden sheets would require a separate row visibility model.
    fmt = root.find("{*}sheetFormatPr")
    require(fmt is None or fmt.get("zeroHeight") not in ("1", "true"))
    cells, ranges = {}, []
    row = max_row = max_col = count = size = formulas = 0
    missing = []
    for record in rows:
        number = int(record.get("r", row + 1))
        require(row < number <= 1048576)
        row = number
        if hidden(record):
            hidden_rows.add(row)
            continue
        col = 0
        for cell in record.findall("{*}c"):
            count += 1
            bounded(count <= 100000)
            if "r" in cell.attrib:
                actual, index = coordinate(cell.attrib["r"])
                require(actual == row and col < index)
                col = index
            else:
                col += 1
            if col in hidden_cols or int(cell.get("s", "0")) in masked:
                continue
            value = read_cell(cell, strings)
            if cell.find("{*}f") is not None:
                formulas += 1
                if not value:
                    require(not agent)
                    value = "〔无缓存〕"
                    missing.append(letter(col) + str(row))
            max_col, max_row = max(max_col, col), max(max_row, row)
            if value and (agent or (row - len(hidden_rows) <= MAX_DIMENSION and col in first_cols)):
                size += len(value.encode("utf-8"))
                bounded(size <= (48000 if agent else MIB))
                cells[row, col] = value
    if agent:
        return cells
    for merge in root.findall("{*}mergeCells/{*}mergeCell"):
        first, last = merge.attrib["ref"].split(":")
        top, left = coordinate(first)
        bottom, right = coordinate(last)
        require(top <= bottom and left <= right)
        max_col, max_row = max(max_col, right), max(max_row, bottom)
        ranges.append((top, left, bottom, right))
        bounded(len(ranges) <= 4096)

    def axis(last, omitted):
        indexes = []
        for i in range(1, last + 1):
            if i not in omitted:
                indexes.append(i)
                if len(indexes) == MAX_DIMENSION:
                    break
        return indexes, last - sum(1 for i in omitted if i <= last)

    ys, height = axis(max_row, hidden_rows)
    xs, width = axis(max_col, hidden_cols)
    merges = []
    for top, left, bottom, right in ranges:
        row_span = [i + 1 for i, y in enumerate(ys) if top <= y <= bottom]
        col_span = [i + 1 for i, x in enumerate(xs) if left <= x <= right]
        if row_span and col_span:
            merges.append(dict(row=row_span[0], column=col_span[0], rows=len(row_span),
                               columns=len(col_span)))
    notices = []
    if formulas:
        notices.append(f"{formulas} 个公式仅显示缓存结果" + (f"，其中 {len(missing)} 个无缓存" if missing else ""))
    if hidden_cols or hidden_rows:
        notices.append("已略过隐藏行列")
    return dict(rows=[[cells.get((y, x), "") for x in xs] for y in ys],
                row_numbers=ys, column_letters=list(map(letter, xs)), merges=merges, uncached=missing,
                total_rows=height, total_columns=width, notices=notices,
                truncated=height > len(ys) or width > len(xs),
                graphics=root.find("{*}drawing") is not None)


def grid(parts, page, agent):
    tabs, omitted = workbook(parts)
    require(1 <= page <= len(tabs))
    strings = []
    masked = hidden_styles(parts)
    if "xl/sharedStrings.xml" in parts:
        strings = [rich_text(s) for s in xml(parts["xl/sharedStrings.xml"]).findall("{*}si")]
    if agent:
        lines = ["可见工作表的非空单元格和缓存值，未含图形、隐藏表及隐藏行列。"]
        total = 0
        for name, path in tabs:
            values = sheet(parts[path], strings, masked, True)
            if values:
                lines.append(f"工作表 {name}")
                for (row, col), value in values.items():
                    line = f"{letter(col)}{row}\t{value}"
                    total += len(line)
                    bounded(total <= 12000)
                    lines.append(line)
        require(total)
        return "\n".join(lines)
    result = sheet(parts[tabs[page - 1][1]], strings, masked, False)
    result.update(sheets=[name for name, _ in tabs], pages=len(tabs), page=page)
    if omitted:
        result["notices"].append("已略过隐藏工作表")
    if result["notices"]:
        result["preview_notice"] = "。".join(result["notices"]) + "。"
    del result["notices"]
    return json.dumps(result, ensure_ascii=False)


def freeze_workbook(parts):
    # Calc's single-page export also includes hidden sheets. Use the ordinary
    # grid alone if an exact 1:1 mapping or cached-only rendering is unsafe.
    _, omitted = workbook(parts)
    require(not omitted and not hidden_styles(parts))
    for name, data in parts.items():
        if not name.startswith("xl/") or not name.endswith(".xml"):
            continue
        root = xml(data)
        changed = False
        for parent in root.iter():
            if local(parent) in ("row", "col"):
                require(not hidden(parent))
            for node in list(parent):
                tag = local(node)
                if tag == "f" and local(parent) == "c":
                    # Freeze scalar cell caches before the file reaches Calc.
                    require(parent.findtext("{*}v"))
                    parent.remove(node)
                    changed = True
                elif tag == "f" and name.startswith("xl/charts/"):
                    # Only local, literal chart ranges. No formula expressions.
                    require(re.fullmatch(r"(?:[\w.]+|'[\w .]+')!\$?[A-Z]+\$?\d+"
                                         r"(?::\$?[A-Z]+\$?\d+)?", node.text or ""))
                elif tag in ("f", "formula", "formula1", "formula2", "definedName",
                             "calculatedColumnFormula", "totalsRowFormula", "connection",
                             "queryTable", "externalReference", "pivotCache"):
                    raise ValueError()
        if changed:
            parts[name] = ET.tostring(root, encoding="utf-8", xml_declaration=True)


def convert(parts, kind):
    if kind == "xlsx":
        freeze_workbook(parts)
    flags = {"ExportNotes": False, "ExportNotesPages": False,
             "ExportHiddenSlides": False, "IsSkipEmptyPages": False,
             "SinglePageSheets": kind == "xlsx"}
    # LibreOffice 6.4 ignores JSON filter options on the command line.
    # Mirror these flags in the per-request profile for the same export.
    properties = "".join(
        f'<prop oor:name="{key}" oor:op="fuse"><value>{str(value).lower()}</value></prop>'
        for key, value in flags.items())
    profile = ROOT / "profile"
    (profile / "user").mkdir(parents=True)
    (profile / "user/registrymodifications.xcu").write_text(
        '<oor:items xmlns:oor="http://openoffice.org/2001/registry">'
        '<item oor:path="/org.openoffice.Office.Common/Security/Scripting">'
        '<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>'
        '<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>'
        '</item><item oor:path="/org.openoffice.Office.Common/Filter/PDF/Export">'
        f'{properties}</item></oor:items>', encoding="utf-8")
    document = ROOT / ("input." + kind)
    with zipfile.ZipFile(document, "w") as archive:
        for path, data in parts.items():
            archive.writestr(path, data)
    options = {key: {"type": "boolean", "value": str(value).lower()}
               for key, value in flags.items()}
    args = [
        "/usr/bin/libreoffice", "-env:UserInstallation=" + profile.as_uri(),
        "--headless", "--invisible", "--nologo", "--norestore", "--nodefault",
        "--nofirststartwizard", "--convert-to",
        f"pdf:{FILTER[kind]}_pdf_Export:" + json.dumps(options, separators=(",", ":")),
        "--outdir", str(ROOT), str(document),
    ]
    isolate(args)
    fd = os.open("input.pdf", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as result:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode))
        bounded(info.st_size <= 24 * MIB)
        data = result.read(24 * MIB + 1)
        require(data.startswith(b"%PDF-") and len(data) == info.st_size)
        sys.stdout.buffer.write(data)


def outline(parts, kind):
    # The server renderer emits only visible paragraphs and sequential slides.
    # Read text from the original, never notes, metadata or other ZIP members.
    def paragraphs(name):
        root = xml(parts[name])
        return "\n".join("".join(t.text or "" for t in p.iter() if local(t) == "t")
                         for p in root.iter() if local(p) == "p")

    if kind == "docx":
        return paragraphs(MAIN[kind])
    require(kind == "pptx")
    count = len([n for n in parts if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)])
    require(1 <= count <= 40)
    return "\n\n".join(paragraphs(f"ppt/slides/slide{i}.xml") for i in range(1, count + 1))


def main():
    limits()
    kind, action, page = sys.argv[1:]
    parts = package(kind, action in ("agent-pdf", "outline"))
    if action == "outline":
        sys.stdout.buffer.write(outline(parts, kind).encode("utf-8"))
    elif action in ("sheet", "cells"):
        text = grid(parts, int(page), action == "cells")
        sys.stdout.buffer.write(text.encode("utf-8"))
    else:
        convert(parts, kind)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, IndexError, AttributeError, zipfile.BadZipFile, ET.ParseError):
        sys.exit(2)
    except (TooLarge, MemoryError):
        sys.exit(3)
