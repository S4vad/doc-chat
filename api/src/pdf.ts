import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

// Returns one string per page. Table rows stay on one line.
export async function extractPdfPages(data: Uint8Array): Promise<string[]> {
  const pdf = await getDocument({ data, useSystemFonts: true }).promise;
  const pages: string[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    const rows = new Map<number, { x: number; w: number; s: string }[]>();
    for (const it of tc.items as any[]) {
      if (!it.str?.trim()) continue;
      const y = Math.round(it.transform[5] / 3) * 3; // same line
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y)!.push({ x: it.transform[4], w: it.width, s: it.str });
    }
    const lines = [...rows.entries()]
      .sort((a, b) => b[0] - a[0]) // top to bottom
      .map(([, items]) => {
        items.sort((a, b) => a.x - b.x);
        let out = "";
        let lastEnd = -Infinity;
        for (const i of items) {
          const gap = i.x - lastEnd;
          out += out ? (gap > 15 ? " | " : gap > 1 ? " " : "") + i.s : i.s;
          lastEnd = i.x + i.w;
        }
        return out;
      });
    pages.push(lines.join("\n"));
  }
  return pages;
}