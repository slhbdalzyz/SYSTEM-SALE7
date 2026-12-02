// A small PDF writer: each page is one picture (a JPEG) filling it. Enough for an invoice made on
// a canvas, with no library: the browser draws the Arabic, the PDF only carries the picture.

export interface PdfPage {
  /** The picture, as JPEG bytes, and its size in pixels. */
  jpeg: Uint8Array;
  widthPx: number;
  heightPx: number;
  /** The page's size in millimetres. */
  widthMm: number;
  heightMm: number;
}

const enc = new TextEncoder();
const pt = (mm: number) => +((mm / 25.4) * 72).toFixed(2);

export function makePdf(pages: PdfPage[]): Blob {
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (b: Uint8Array | string) => {
    const bytes = typeof b === "string" ? enc.encode(b) : b;
    chunks.push(bytes);
    size += bytes.length;
  };
  const obj = (n: number, body: () => void) => {
    offsets[n] = size;
    push(`${n} 0 obj\n`);
    body();
    push("\nendobj\n");
  };
  push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  // 1 = catalog, 2 = page list, then three objects per page: the page, its picture, its drawing.
  const pageNo = (i: number) => 3 + i * 3;
  obj(1, () => push("<< /Type /Catalog /Pages 2 0 R >>"));
  obj(2, () => push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${pageNo(i)} 0 R`).join(" ")}] /Count ${pages.length} >>`));
  pages.forEach((p, i) => {
    const n = pageNo(i);
    const w = pt(p.widthMm);
    const h = pt(p.heightMm);
    obj(n, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${n + 1} 0 R >> >> /Contents ${n + 2} 0 R >>`));
    obj(n + 1, () => {
      push(`<< /Type /XObject /Subtype /Image /Width ${p.widthPx} /Height ${p.heightPx} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`);
      push(p.jpeg);
      push("\nendstream");
    });
    const draw = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    obj(n + 2, () => push(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`));
  });
  const xref = size;
  const count = 3 + pages.length * 3;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let n = 1; n < count; n++) push(`${String(offsets[n]).padStart(10, "0")} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(chunks as BlobPart[], { type: "application/pdf" });
}

/** A canvas as JPEG bytes. */
export async function jpegOf(canvas: HTMLCanvasElement, quality = 0.9): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((ok, bad) => canvas.toBlob((b) => (b ? ok(b) : bad(new Error("ما قدرناش نرسم الفاتورة"))), "image/jpeg", quality));
  return new Uint8Array(await blob.arrayBuffer());
}
