import { PDFDocument } from "pdf-lib";

export async function imageToPdf(
  imageBytes: Buffer,
  dpi: number
): Promise<Uint8Array> {

  if (
    !imageBytes.length ||
    !Number.isFinite(dpi) ||
    dpi <= 0
  ) {
    throw new Error("Invalid image input");
  }

  const document = await PDFDocument.create();

  const image = await document.embedPng(imageBytes);

  const width = (image.width * 72) / dpi;
  const height = (image.height * 72) / dpi;

  const page = document.addPage([width, height]);

  page.drawImage(image, {
    x: 0,
    y: 0,
    width,
    height,
  });

  return document.save();
}