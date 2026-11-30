"""Fill explicitly selected body markers in a project-owned Word template."""

import io
import json
import sys
from xml.dom import Node, minidom
from xml.parsers.expat import ExpatError
from zipfile import BadZipFile, ZipFile


WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XML = "http://www.w3.org/XML/1998/namespace"
BODY_PART = "word/document.xml"


def render(template, document, selected):
    sections = {section["id"]: section for section in document["sections"]}
    if len(sections) != len(document["sections"]) or len(set(selected)) != len(selected):
        raise ValueError("Duplicate Word section ID.")
    unknown = set(selected) - sections.keys()
    if unknown:
        raise ValueError(f"Unknown Word section: {', '.join(sorted(unknown))}")
    output = io.BytesIO()
    with ZipFile(template) as source:
        xml = minidom.parseString(source.read(BODY_PART))
        bodies = xml.getElementsByTagNameNS(WORD, "body")
        if len(bodies) != 1:
            raise ValueError("Expected one Word document body.")
        body = bodies[0]
        prefix = body.prefix or "w"

        def element(tag):
            return xml.createElementNS(WORD, f"{prefix}:{tag}" if body.prefix else tag)

        def attribute(node, tag, value):
            if not body.prefix:
                node.setAttribute("xmlns:w", WORD)
            node.setAttributeNS(WORD, f"{prefix}:{tag}", str(value))

        def paragraph(value, header=False):
            p, run, text = map(element, ("p", "r", "t"))
            text.setAttributeNS(XML, "xml:space", "preserve")
            text.appendChild(xml.createTextNode(str(value)))
            if header:
                props = run.appendChild(element("rPr"))
                props.appendChild(element("b"))
            run.appendChild(text)
            p.appendChild(run)
            return p

        def table(section):
            columns = section["columns"]
            t = element("tbl")
            props = t.appendChild(element("tblPr"))
            width = props.appendChild(element("tblW"))
            attribute(width, "w", 5000)
            attribute(width, "type", "pct")
            borders = props.appendChild(element("tblBorders"))
            for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
                attribute(borders.appendChild(element(edge)), "val", "single")
            grid = t.appendChild(element("tblGrid"))
            for _ in columns:
                attribute(grid.appendChild(element("gridCol")), "w", 9000 // len(columns))
            for index, row in enumerate([columns, *section["rows"]]):
                if len(row) != len(columns):
                    raise ValueError(f"Unexpected row width in {section['id']}.")
                tr = t.appendChild(element("tr"))
                tr_props = tr.appendChild(element("trPr"))
                tr_props.appendChild(element("cantSplit"))
                if index == 0:
                    tr_props.appendChild(element("tblHeader"))
                for value in row:
                    tr.appendChild(element("tc")).appendChild(paragraph(value, index == 0))
            return t

        def text_of(p):
            return "".join(
                child.data for piece in p.getElementsByTagNameNS(WORD, "t")
                for child in piece.childNodes if child.nodeType == Node.TEXT_NODE
            ).strip()

        for section_id in selected:
            marker = "{{docs." + section_id + "}}"
            matches = [node for node in body.childNodes
                       if node.nodeType == Node.ELEMENT_NODE and node.namespaceURI == WORD
                       and node.localName == "p" and text_of(node) == marker]
            if len(matches) != 1:
                raise ValueError(f"Expected exactly one standalone marker {marker}; found {len(matches)}.")
            node = matches[0]
            if any(node.getElementsByTagNameNS(WORD, tag) for tag in (
                "sectPr", "drawing", "object", "pict", "bookmarkStart", "bookmarkEnd", "fldChar", "fldSimple",
                "hyperlink", "ins", "del", "commentReference", "commentRangeStart", "commentRangeEnd", "br", "cr", "tab"
            )):
                raise ValueError(f"Marker {marker} must be a plain paragraph.")
            section = sections[section_id]
            if section.get("description"):
                body.insertBefore(paragraph(section["description"]), node)
            body.insertBefore(table(section), node)
            body.removeChild(node)
        with ZipFile(output, "w") as result:
            for entry in source.infolist():
                result.writestr(entry, xml.toxml(encoding="UTF-8") if entry.filename == BODY_PART else source.read(entry))
    return output.getvalue()


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(render(sys.argv[1], json.load(sys.stdin), sys.argv[2:]))
    except (BadZipFile, ExpatError, KeyError, ValueError, OSError) as error:
        sys.exit(f"Word rendering failed: {error}")
