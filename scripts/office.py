"""Extract bounded plain text from DOCX and XLSX without unpacking files to disk."""
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

def xml(archive, name):
    with archive.open(name) as source:
        body = source.read(8_000_001)
    if len(body) > 8_000_000 or b'<!DOCTYPE' in body.upper() or b'\0' in body:
        raise ValueError("unsupported XML")
    return ET.fromstring(body)

def text(node):
    return "".join(t.text or "" for t in node.iterfind(".//{*}t"))

def extract(archive, kind):
    if len(archive.infolist()) > 2000 or sum(x.file_size for x in archive.infolist()) > 50_000_000:
        raise ValueError("file too large")
    if kind == "docx":
        for p in xml(archive,"word/document.xml").iterfind(".//{*}p"):
            yield text(p)
        return
    strings = []
    if "xl/sharedStrings.xml" in archive.namelist():
        strings = [text(i) for i in xml(archive,"xl/sharedStrings.xml").iterfind("{*}si")]
    for name in sorted(archive.namelist()):
        if not re.fullmatch(r"xl/worksheets/sheet\d+\.xml", name):
            continue
        yield name
        for row in xml(archive,name).iterfind(".//{*}row"):
            cells = []
            for cell in row.iterfind("{*}c"):
                v = cell.findtext("{*}v", "")
                if cell.get("t") == "s":
                    v = strings[int(v)]
                elif cell.get("t") == "inlineStr":
                    v = text(cell)
                cells.append(cell.get("r","") + "=" + v)
            yield "\t".join(cells)

if __name__ == "__main__":
    n = 0
    sys.stdout.reconfigure(encoding="utf-8")
    with zipfile.ZipFile(sys.argv[1]) as archive:
        for line in extract(archive, sys.argv[2]):
            print(line[:16001-n])
            n += len(line)+1
            if n >= 16001:
                break
