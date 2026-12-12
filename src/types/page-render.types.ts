export interface RenderedPage {
  pageNumber: number;

  originalRotation: number;

  dpi: number;
  scale: number;

  width: number;
  height: number;

  pdfView: number[];

  viewportTransform: number[];

  mimeType: "image/png";

  sha256: string;

  bytes: Buffer;
}