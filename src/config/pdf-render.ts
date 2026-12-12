import "dotenv/config";

export const pdfRenderConfig = {
  dpi: Number(process.env.PDF_RENDER_DPI || 300),

  maxPixels: Number(
    process.env.PDF_RENDER_MAX_PIXELS || 25000000
  ),
};

if (
  !Number.isSafeInteger(pdfRenderConfig.dpi) ||
  pdfRenderConfig.dpi < 72 ||
  pdfRenderConfig.dpi > 600 ||
  !Number.isSafeInteger(pdfRenderConfig.maxPixels) ||
  pdfRenderConfig.maxPixels <= 0
) {
  throw new Error("Invalid PDF rendering configuration");
}