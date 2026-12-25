"""Make small test EPUBs.

    python tools/make_sample_epub.py out.epub          # EPUB 3: nav, print page numbers, footnotes, figure, cover
    python tools/make_sample_epub.py out.epub --epub2  # EPUB 2: NCX table of contents, no page numbers
"""
import io
import sys
import zipfile

import pymupdf

LOREM = ("The river towns grew rich on the salt trade, and their merchants kept careful ledgers of every "
         "boat that passed the fort. Historians have long argued about how large the trade really was. ")


def png(w, h, color):
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, w, h), 0)
    pix.set_rect(pix.irect, color)
    return pix.tobytes("png")


def chapter(n, title, epub3, pages):
    pb = (lambda p: f'<span epub:type="pagebreak" role="doc-pagebreak" id="page{p}" title="{p}"/>') if epub3 else (lambda p: "")
    body = [f'<h1 id="ch{n}">Chapter {n}</h1>', f"<h2>{title}</h2>"]
    for i in range(6):
        if i % 3 == 0:
            body.append(pb(pages.pop(0)) if pages else "")
        note = f'<a epub:type="noteref" href="notes.xhtml#n{n}{i}"><sup>{n * 10 + i}</sup></a>' if i == 1 else ""
        body.append(f"<p>{LOREM * 2}This claim needs a source.{note} {LOREM}</p>")
    if n == 1:
        body.append('<figure><img src="images/map.png" alt="map"/><figcaption>Figure 1. The salt route along the river.</figcaption></figure>')
        body.append("<ul><li>Salt from the coast</li><li>Cloth from the hills</li></ul>")
        body.append('<p>Founded in 1450 and rebuilt 300 years later, the fort held 25 guns.</p>')
    return f"""<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Ch {n}</title>
<style>p {{ margin: 0 }}</style></head><body>{''.join(body)}</body></html>"""


def main(out, epub2=False):
    epub3 = not epub2
    titles = ["The Salt Road", "Merchants and Forts", "The Long Decline"]
    pages = list(range(1, 40))
    z = zipfile.ZipFile(out, "w")
    z.writestr(zipfile.ZipInfo("mimetype"), "application/epub+zip")
    z.writestr("META-INF/container.xml", """<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>""")
    z.writestr("OEBPS/images/cover.png", png(600, 900, (40, 70, 120)))
    z.writestr("OEBPS/images/map.png", png(500, 300, (200, 170, 90)))
    z.writestr("OEBPS/images/dot.png", png(10, 10, (0, 0, 0)))
    z.writestr("OEBPS/cover.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="images/cover.png" alt="Cover"/></body></html>')
    z.writestr("OEBPS/title.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Rivers of Salt</h1><p>A History of the River Towns</p><p>Asha Rao</p></body></html>')
    for i, t in enumerate(titles, 1):
        z.writestr(f"OEBPS/ch{i}.xhtml", chapter(i, t, epub3, pages))
    notes = "".join(f'<aside epub:type="footnote" id="n{n}1"><p>{n * 10 + 1}. Ledger of the fort, vol. {n}.</p></aside>' for n in (1, 2, 3))
    z.writestr("OEBPS/notes.xhtml", f'<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>Notes</h1>{notes}</body></html>')
    items = ['<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>',
             '<item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>',
             *[f'<item id="ch{i}" href="ch{i}.xhtml" media-type="application/xhtml+xml"/>' for i in (1, 2, 3)],
             '<item id="notes" href="notes.xhtml" media-type="application/xhtml+xml"/>',
             '<item id="map" href="images/map.png" media-type="image/png"/>',
             '<item id="dot" href="images/dot.png" media-type="image/png"/>']
    if epub3:
        items.append('<item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>')
        items.append('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>')
        lis = "".join(f'<li><a href="ch{i}.xhtml#ch{i}">Chapter {i}: {t}</a></li>' for i, t in enumerate(titles, 1))
        z.writestr("OEBPS/nav.xhtml", f'<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>'
                                      f'<nav epub:type="toc"><ol>{lis}<li><a href="notes.xhtml">Notes</a></li></ol></nav></body></html>')
        meta_cover = ""
    else:
        items.append('<item id="cover-img" href="images/cover.png" media-type="image/png"/>')
        items.append('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>')
        pts = "".join(f'<navPoint id="p{i}" playOrder="{i}"><navLabel><text>{t}</text></navLabel><content src="ch{i}.xhtml"/></navPoint>'
                      for i, t in enumerate(titles, 1))
        z.writestr("OEBPS/toc.ncx", f'<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap>{pts}</navMap></ncx>')
        meta_cover = '<meta name="cover" content="cover-img"/>'
    spine = "".join(f'<itemref idref="{i}"/>' for i in ("cover", "title", "ch1", "ch2", "ch3", "notes"))
    z.writestr("OEBPS/content.opf", f"""<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="{'3.0' if epub3 else '2.0'}" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">sample-{'3' if epub3 else '2'}</dc:identifier>
<dc:title>Rivers of Salt</dc:title><dc:creator>Asha Rao</dc:creator><dc:language>en</dc:language>
<dc:publisher>Test Press</dc:publisher><dc:date>2019-04-01</dc:date>{meta_cover}</metadata>
<manifest>{''.join(items)}</manifest><spine{' toc="ncx"' if not epub3 else ''}>{spine}</spine></package>""")
    z.close()
    print("wrote", out)


if __name__ == "__main__":
    main(sys.argv[1], "--epub2" in sys.argv)
