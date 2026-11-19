# Fills a copy of the Google Merchant Center "Products source" template with every Active product (one row per size)
# from the live public API. Same ids / values as the live XML feed (Website/app/feeds/google.xml/route.ts).
import json, re, sys, urllib.request, copy
from openpyxl import load_workbook
from openpyxl.styles import Font, Alignment

SRC = r"D:\saff\Google Merchant Center feed - Products source.xlsx"
OUT = sys.argv[1]
API = "https://www.saffronvastra.com/api/v1/products"
SITE = "https://www.saffronvastra.com"
BRAND = "Saffron Vastra"

def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "catalogue-export/1.0", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)

products, page = [], 1
while True:
    b = get(f"{API}?page={page}&limit=50")
    products += b.get("items") or []
    if page >= (b.get("pagination") or {}).get("totalPages", 1) or not b.get("items"):
        break
    page += 1
seen, uniq = set(), []
for p in products:
    if p["slug"] not in seen:
        seen.add(p["slug"]); uniq.append(p)
products = [p for p in uniq if (p.get("status") or "Active") == "Active"]

EMOJI = re.compile("[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200D\u20E3\U0001F1E6-\U0001F1FF]")
CTRL = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]")
def plain(t, n):
    # one line only: Merchant Center reads every line break inside a cell as a new row ("missing required attribute: id")
    t = CTRL.sub("", EMOJI.sub("", str(t or "")))
    t = re.sub(r"\s*[\r\n\t]+\s*", " ", t)
    t = re.sub(r" {2,}", " ", t).strip()
    if len(t) <= n: return t
    cut = t[:n].rsplit(" ", 1)[0]
    return cut.rstrip(" ,.;:-") + "…"
money = lambda r: f"{r:.2f} INR"
def absolute(u):
    if not u: return None
    return u if u.startswith("http") else SITE + ("" if u.startswith("/") else "/") + u
def material_of(m):
    return "/".join(x.strip() for x in str(m or "").split(",") if x.strip() and x.strip().lower() != "fabric")

# colour words, in the order they are looked for in the product's own title (the first one named wins)
COLOURS = ["off-white", "ivory", "cream", "beige", "white", "black", "navy", "royal blue", "powder blue", "teal",
           "turquoise", "blue", "emerald", "olive", "sage", "green", "maroon", "burgundy", "wine", "red", "pink",
           "magenta", "fuchsia", "dusty rose", "rose", "purple", "camel", "taupe", "lavender", "mustard", "yellow", "orange", "rust", "brown", "tan", "grey", "gray",
           "gold", "silver", "multicolour", "multicolor"]
def colour_of(title):
    t = title.lower()
    hits = [(t.find(c), c) for c in COLOURS if re.search(rf"\b{re.escape(c)}\b", t)]
    return min(hits)[1].title() if hits else ""
def pattern_of(title):
    t = title.lower()
    for word, label in [("paisley", "Paisley"), ("floral", "Floral embroidery"), ("flower", "Floral embroidery"),
                        ("botanical", "Botanical embroidery"), ("suzani", "Suzani embroidery")]:
        if word in t: return label
    return "Embroidered"

rows = []
for p in products:
    imgs = [absolute(i if isinstance(i, str) else i.get("url")) for i in (p.get("images") or [])]
    imgs = [u for u in imgs if u]
    if not imgs: continue
    base = (p.get("basePriceMinor") or 0) / 100
    compare = (p.get("comparePriceMinor") or 0) / 100
    title = plain(p["title"], 140).replace(" | ", " – ")
    desc = plain(p.get("description") or p.get("shortDescription") or p["title"], 4900)
    variants = [v for v in (p.get("variants") or []) if v.get("sku") and (v.get("status") or "Active") == "Active"]
    for v in variants or [{"sku": p["id"], "size": None}]:
        price = v["priceOverrideMinor"] / 100 if isinstance(v.get("priceOverrideMinor"), (int, float)) else base
        on_sale = compare > price
        colour = v.get("colourName") if v.get("colourName") not in (None, "", "Standard") else colour_of(p["title"])
        rows.append({
            "A": v["sku"],
            "B": f"{title} – Size {v['size']}" if v.get("size") else title,
            "C": desc,
            "D": "out_of_stock" if p.get("availabilityMode") == "Unavailable" else "in_stock",
            "G": f"{SITE}/products/{p['slug']}",
            "I": imgs[0],
            "J": money(compare if on_sale else price),
            "K": money(price) if on_sale else "",
            "M": "no",
            "P": BRAND,
            "S": ",".join(imgs[1:11]),
            "T": "new",
            "U": "no",
            "V": colour,
            "W": v.get("size") or "",
            "X": "regular",
            "Y": "IN",
            "Z": "unisex",
            "AA": material_of(p.get("material")),
            "AB": pattern_of(p["title"]),
            "AC": "adult",
            "AK": p["id"],
        })

wb = load_workbook(SRC)
ws = wb.active
style_row = 3
styles = {c.column_letter: (copy.copy(c.font), copy.copy(c.alignment), copy.copy(c.border), copy.copy(c.fill), c.number_format)
          for c in ws[style_row]}
# the template says: delete the description / instruction / example rows (2 to 5) before uploading
ws.delete_rows(2, ws.max_row - 1)
for r, data in enumerate(rows, start=2):
    for cell in ws[1]:
        col = cell.column_letter
        c = ws[f"{col}{r}"]
        c.value = data.get(col, None) or None
        f, a, b, fill, nf = styles[col]
        c.font, c.border, c.fill, c.number_format = f, b, fill, "@"
        c.alignment = Alignment(vertical="top", wrap_text=False)
# keep the template's dropdown lists, now over the data rows
last = len(rows) + 1
for dv in ws.data_validations.dataValidation:
    cols = sorted({re.match(r"[A-Z]+", rng.coord).group() for rng in dv.sqref.ranges} |
                  {re.match(r"[A-Z]+", rng.coord.split(":")[-1]).group() for rng in dv.sqref.ranges})
    first, end = cols[0], cols[-1]
    dv.sqref = __import__("openpyxl").worksheet.cell_range.MultiCellRange(f"{first}2:{end}{max(last, 2)}")
# header: =HYPERLINK(url, "name") formulas have no stored value once openpyxl saves, and an importer reading values
# would see blank headers. Keep the same names as plain text, with the same help link on the cell.
for cell in ws[1]:
    m = re.match(r'=HYPERLINK\("([^"]+)",\s*"([^"]+)"\)', str(cell.value or ""))
    if m:
        cell.value = m.group(2)
        cell.hyperlink = m.group(1)
ws.freeze_panes = "B2"
wb.save(OUT)

# Same data as a tab-separated file (the format Merchant Center file uploads read natively), header = attribute names.
headers = [str(c.value) for c in ws[1]]
letters = [c.column_letter for c in ws[1]]
tsv = OUT.rsplit(".", 1)[0] + ".tsv"
with open(tsv, "w", encoding="utf-8", newline="") as fh:
    fh.write("\t".join(headers) + "\n")
    for data in rows:
        vals = [str(data.get(l, "") or "") for l in letters]
        assert not any(ch in v for v in vals for ch in "\t\r\n"), data["A"]
        fh.write("\t".join(vals) + "\n")
print("tsv:", tsv)
print(json.dumps({"products": len(products), "rows": len(rows),
                  "no_colour": sorted({r['AK'] for r in rows if not r['V']}).__len__(),
                  "sale_rows": sum(1 for r in rows if r['K'])}))
