export interface PageInformation {
  pageNumber: number;
  width: number | null;
  height: number | null;
  rotation: number | null;
  nativeTextLength: number | null;
  requiresOCR: boolean | null;
  status: "ENUMERATED" | "FAILED";
  error: string | null;
}

export class PdfService {
  async inspectPdf(bytes: Uint8Array) {
    const { getDocument } = await import(
      "pdfjs-dist/legacy/build/pdf.mjs"
    );

    const loadingTask = getDocument({
      data: bytes,
      stopAtErrors: true,
    });

    try {
      const document = await loadingTask.promise;

      const totalPages = document.numPages;

      const pages: PageInformation[] = [];

      // Enumerate every physical page
      for (
        let pageNumber = 1;
        pageNumber <= totalPages;
        pageNumber++
      ) {
        try {
          const page = await document.getPage(pageNumber);

          try {
            const viewport = page.getViewport({
              scale: 1,
            });

            const textContent =
              await page.getTextContent();

            const nativeText = textContent.items
              .map((item) =>
                "str" in item ? item.str : ""
              )
              .join(" ")
              .trim();

            pages.push({
              pageNumber,
              width: viewport.width,
              height: viewport.height,
              rotation: page.rotate,
              nativeTextLength: nativeText.length,
              requiresOCR: nativeText.length === 0,
              status: "ENUMERATED",
              error: null,
            });

            console.log(
              `Page ${pageNumber}/${totalPages} inspected`
            );
          } finally {
            page.cleanup();
          }
        } catch (error) {
          pages.push({
            pageNumber,
            width: null,
            height: null,
            rotation: null,
            nativeTextLength: null,
            requiresOCR: null,
            status: "FAILED",
            error:
              error instanceof Error
                ? error.message
                : String(error),
          });
        }
      }

      const failedPages = pages.filter(
        (page) => page.status === "FAILED"
      ).length;

      return {
        totalPages,
        enumeratedPages: pages.length,
        successfulPages: totalPages - failedPages,
        failedPages,
        pagesRequiringOCR: pages.filter(
          (page) => page.requiresOCR === true
        ).length,
        pages,
      };
    } finally {
      await loadingTask.destroy();
    }
  }
}