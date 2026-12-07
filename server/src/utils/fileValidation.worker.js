import { parentPort, workerData } from "node:worker_threads";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";

const buffer = Buffer.from(workerData.buffer);
try {
  if (workerData.mimeType === "application/pdf") {
    // Require a complete PDF envelope; the parser checks objects and page tree.
    if (!/%%EOF\s*$/.test(buffer.subarray(-2048).toString("latin1")))
      throw new Error("Incomplete PDF");
    const pdf = await PDFDocument.load(buffer, {
      throwOnInvalidObject: true,
      updateMetadata: false,
    });
    if (pdf.isEncrypted || pdf.getPageCount() < 1)
      throw new Error("Unreadable PDF");
  } else {
    const image = sharp(buffer, {
      failOn: "warning",
      limitInputPixels: 16_000_000,
    });
    const metadata = await image.metadata();
    const expected = workerData.mimeType === "image/jpeg" ? "jpeg" : "png";
    if (metadata.format !== expected) throw new Error("Image format mismatch");
    // Decode rather than accepting a plausible header. Return no altered image.
    await image.resize(1, 1).raw().toBuffer();
  }
  parentPort.postMessage(true);
} catch {
  // Parser messages can contain file content; the caller gets a generic error.
  parentPort.postMessage(false);
}
