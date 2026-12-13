import { createHash } from "node:crypto";
import { createCanvas } from "@napi-rs/canvas";

import { pdfRenderConfig } from "../config/pdf-render";
import type { RenderedPage } from "../types/page-render.types";

export class PageRenderService {
  async renderPage(
    pdfBytes: Uint8Array,
    pageNumber: number,
    dpi = pdfRenderConfig.dpi
  ): Promise<RenderedPage> {

    // 1. Validate input

    if (
      !Number.isSafeInteger(pageNumber) ||
      pageNumber < 1 || !Number.isSafeInteger(dpi) || dpi < 72 || dpi > 600
    ) {
      throw new Error("Invalid physical page number");
    }

    if (!pdfBytes.length) {
      throw new Error("Empty PDF");
    }

    // 2. Import PDF.js

    const { getDocument } = await import(
      "pdfjs-dist/legacy/build/pdf.mjs"
    );

    const loadingTask = getDocument({
      data: Uint8Array.from(pdfBytes),
      stopAtErrors: true,
    });

    try {
      const document = await loadingTask.promise;

      if (pageNumber > document.numPages) {
        throw new Error(
          "Page number exceeds document size"
        );
      }

      // 3. Get physical page

      const page = await document.getPage(pageNumber);

      try {
        const scale = dpi / 72;

        const viewport = page.getViewport({
          scale,
          rotation: page.rotate,
        });

        const width = Math.ceil(viewport.width);
        const height = Math.ceil(viewport.height);

        // 4. Validate dimensions

        if (
          !Number.isSafeInteger(width) ||
          !Number.isSafeInteger(height) ||
          width <= 0 ||
          height <= 0 ||
          width * height > pdfRenderConfig.maxPixels
        ) {
          throw new Error(
            "Page exceeds rendering limits"
          );
        }

        // 5. Create canvas directly

        const canvas = createCanvas(width, height);

        const context = canvas.getContext("2d");

        try {
          // 6. Render PDF into canvas

          type RenderParameters =
            Parameters<typeof page.render>[0];

          await page.render({
            canvas:
              canvas as unknown as RenderParameters["canvas"],

            canvasContext:
              context as unknown as RenderParameters["canvasContext"],

            viewport,

            background: "rgb(255,255,255)",
          }).promise;

          // 7. Generate PNG

          const bytes = canvas.toBuffer("image/png");

          if (bytes.length === 0) {
            throw new Error("Rendered image is empty");
          }

          // 8. Calculate SHA-256

          const sha256 = createHash("sha256")
            .update(bytes)
            .digest("hex");

          // 9. Return image and metadata

          return {
            pageNumber,

            originalRotation: page.rotate,

            dpi,

            scale,

            width,
            height,

            pdfView: [...page.view],

            viewportTransform: [...viewport.transform],

            mimeType: "image/png",

            sha256,

            bytes,
          };

        } finally {
          // Release the large canvas backing surface

          canvas.width = 1;
          canvas.height = 1;
        }

      } finally {
        page.cleanup();
      }

    } finally {
      await loadingTask.destroy();
    }
  }
}
