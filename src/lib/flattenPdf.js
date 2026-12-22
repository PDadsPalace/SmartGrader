// Kami (and other PDF apps) save student writing as "annotations" layered on top of the page.
// Google Drive's viewer shows that layer, but the AI only reads the page underneath, so it saw
// a blank worksheet and gave a 0. This merges ("bakes") the layer into the page before grading.
// If anything goes wrong, the original PDF is returned unchanged.
export async function flattenPdfAnnotations(buffer) {
    try {
        const mupdf = await import("mupdf");
        const doc = mupdf.Document.openDocument(buffer, "application/pdf").asPDF();
        if (!doc) return buffer;
        let annots = 0;
        for (let i = 0; i < doc.countPages(); i++) {
            const page = doc.loadPage(i);
            annots += page.getAnnotations().length + page.getWidgets().length;
        }
        if (annots === 0) { console.log(`[pdf] no annotation layer (${buffer.length} bytes)`); doc.destroy?.(); return buffer; }
        doc.bake(true, true);
        const out = Buffer.from(doc.saveToBuffer("garbage=compact,compress").asUint8Array());
        doc.destroy?.();
        console.log(`[pdf] merged ${annots} annotations into the page (${buffer.length} -> ${out.length} bytes)`);
        out.mergedAnnots = annots;
        return out;
    } catch (err) {
        console.warn("Could not flatten PDF annotations; using the original file.", err?.message || err);
        return buffer;
    }
}
