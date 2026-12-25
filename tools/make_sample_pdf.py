"""Builds a small test book: text chapters, running headers, page numbers, a figure with caption,
and one scanned (image-only) page. Usage: python tools/make_sample_pdf.py out.pdf"""
import sys

import pymupdf

PARA = [
    "In the spring of 1453 the Ottoman army gathered before the walls of Constantinople. The city had stood for "
    "more than a thousand years, protected by the great Theodosian walls and by the waters that surrounded it on "
    "three sides.",
    "Sultan Mehmed II was only twenty-one, yet he had planned the campaign with remarkable care. He commissioned "
    "enormous cannon from a Hungarian engineer named Orban, whose guns could hurl stone balls weighing more than "
    "five hundred kilograms against the ancient fortifications.",
    "Inside the city, Emperor Constantine XI commanded perhaps seven thousand defenders. Help from the West was "
    "promised but never came in sufficient numbers, and the defenders knew that time was not on their side.",
    "Many observers expected the Sultan to raise the siege before winter set in, as earlier besiegers had done. "
    "Instead he dragged his ships overland into the Golden Horn, outflanking the great chain that guarded the harbour.",
]
SCIENCE = [
    "Photosynthesis is the process by which green plants convert light energy into chemical energy. Chlorophyll "
    "absorbs light most strongly in the blue and red parts of the spectrum, which is why leaves appear green.",
    "The light-dependent reactions take place in the thylakoid membranes, where water is split and oxygen is "
    "released as a by-product. The energy captured is stored temporarily in molecules of ATP and NADPH.",
    "In the Calvin cycle, which occurs in the stroma, carbon dioxide is fixed into organic molecules. The enzyme "
    "RuBisCO catalyses this step and is thought to be the most abundant protein on Earth.",
]


def text_page(doc, header, num, heading=None, paras=()):
    page = doc.new_page(width=420, height=640)
    page.insert_text((40, 30), header, fontsize=8, fontname="helv")
    page.insert_text((205, 620), str(num), fontsize=8, fontname="helv")
    y = 60
    if heading:
        page.insert_textbox(pymupdf.Rect(40, y, 380, y + 60), heading, fontsize=20, fontname="tibo")
        y += 70
    for p in paras:
        r = pymupdf.Rect(40, y, 380, 600)
        left = page.insert_textbox(r, "    " + p, fontsize=10.5, fontname="tiro", lineheight=1.35)
        used = (r.height - left) if left >= 0 else r.height
        y += used + 8
    return page, y


def main(out):
    doc = pymupdf.open()
    n = 1
    text_page(doc, "THE FALL OF CITIES", n, "Chapter 1: The Siege", PARA[:2]); n += 1
    page, y = text_page(doc, "THE FALL OF CITIES", n, None, PARA[2:]); n += 1
    # figure: a drawn "map" rendered to an image and embedded
    tmp = pymupdf.open()
    tp = tmp.new_page(width=300, height=160)
    tp.draw_rect(tp.rect, color=(0.2, 0.3, 0.6), fill=(0.85, 0.9, 1))
    tp.draw_circle((150, 80), 50, color=(0.6, 0.2, 0.1), fill=(0.95, 0.8, 0.6))
    tp.insert_text((105, 85), "Constantinople", fontsize=11)
    png = tp.get_pixmap(dpi=120).tobytes("png")
    page.insert_image(pymupdf.Rect(60, y + 10, 360, y + 170), stream=png)
    page.insert_text((60, y + 185), "Figure 1. The city and its walls in 1453.", fontsize=9, fontname="tiit")

    text_page(doc, "THE FALL OF CITIES", n, "Chapter 2: How Plants Eat Light", SCIENCE[:2]); n += 1
    # scanned page: render a text page to an image, then make an image-only page
    scratch = pymupdf.open()
    text_page(scratch, "THE FALL OF CITIES", n, None, SCIENCE[2:] + PARA[:1])
    pix = scratch[0].get_pixmap(dpi=200)
    sp = doc.new_page(width=420, height=640)
    sp.insert_image(sp.rect, stream=pix.tobytes("png"))
    doc.set_metadata({"title": "Sample Book of Sieges and Leaves", "author": "Test Author"})
    doc.save(out)
    print("wrote", out, len(doc), "pages")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "sample.pdf")
