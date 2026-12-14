import { doclingConfig } from "../config/docling";
import type {
  DoclingResponse,
} from "../types/docling.types";

export class DoclingHttpError extends Error {
  constructor(readonly status: number) {
    super(`Docling HTTP error: ${status}`);
  }
}

export class DoclingService {
  async checkHealth() {
    const response = await fetch(
      `${doclingConfig.baseURL}/health`,
      {
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      }
    );

    if (!response.ok) {
      throw new Error("Docling is not available");
    }

    return response.json();
  }

  async extractPdf(
  bytes: Uint8Array,
  filename: string,
  startPage: number,
  endPage: number,
  options: {
    enableCharts?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<DoclingResponse> {
    options.signal?.throwIfAborted();
    // 1. Validate input

    if (
      !Number.isInteger(startPage) ||
      !Number.isInteger(endPage) ||
      startPage < 1 ||
      endPage < startPage
    ) {
      throw new Error("Invalid page range");
    }

    if (
      bytes.length === 0 ||
      bytes.length > 100 * 1024 * 1024
    ) {
      throw new Error("Invalid PDF size");
    }

    // 2. Create FormData

    const form = new FormData();

    const blob = new Blob(
      [Uint8Array.from(bytes)],
      {
        type: "application/pdf",
      }
    );

    form.append("files", blob, filename);

    // 3. Input and output formats

    form.append("from_formats", "pdf");

    form.append("to_formats", "json");
    form.append("to_formats", "md");

    form.append("pipeline", "standard");

    // 4. OCR configuration

    form.append("do_ocr", "true");

    form.append("force_ocr", "true");

    form.append(
      "ocr_preset",
      doclingConfig.ocrPreset
    );

    form.append("ocr_lang", "en");

    form.append(
      "pdf_backend",
      "docling_parse"
    );

    // 5. Table extraction

    form.append(
      "do_table_structure",
      "true"
    );

    form.append(
      "table_structure_preset",
      doclingConfig.tablePreset
    );

    form.append("table_mode", "accurate");

    form.append(
      "table_cell_matching",
      "true"
    );

    // 6. Page range

    form.append(
      "page_range",
      String(startPage)
    );

    form.append(
      "page_range",
      String(endPage)
    );

    // 7. Image configuration

    form.append(
      "image_export_mode",
      "placeholder"
    );

    form.append("include_images", "false");

    form.append(
      "include_page_images",
      "false"
    );

    const enableCharts = options.enableCharts === true;

    form.append(
    "do_picture_classification",
    String(enableCharts)
    );

    form.append(
    "do_chart_extraction",
    String(enableCharts)
    );

    if (enableCharts) {
    form.append(
        "chart_extraction_preset",
        doclingConfig.chartPreset
    );
    }
    // 8. Error handling

    form.append("abort_on_error", "true");

    form.append("document_timeout",enableCharts ? "1800" : "540");

    // Return JSON instead of ZIP

    form.append("target_type", "inbody");

    options.signal?.throwIfAborted();
    const timeout = enableCharts ? doclingConfig.visualTimeout : doclingConfig.timeout;
    const deadline = AbortSignal.timeout(timeout);
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    console.log(`Extracting pages ${startPage}-${endPage}`);

    let result: DoclingResponse;
    try {
      const response = await fetch(`${doclingConfig.baseURL}/v1/convert/file`, {
        method: "POST",
        body: form,
        headers: { Accept: "application/json" },
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new DoclingHttpError(response.status);
      }
      result = (await response.json()) as DoclingResponse;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (deadline.aborted) throw new Error(`Docling request timed out after ${timeout} ms`, { cause: error });
      throw error;
    }

    // 10. Validate extraction status

    if (
      result.status !== "success" ||
      (result.errors?.length ?? 0) > 0
    ) {
      const firstError = result.errors?.[0];
      const detail = enableCharts && firstError && typeof firstError === "object" && "error_message" in firstError &&
        typeof firstError.error_message === "string" ? firstError.error_message.slice(0, 500) : "";
      throw new Error(
        `Docling extraction failed: ${result.status}${detail ? ` (${detail})` : ""}`
      );
    }

    const document =
      result.document?.json_content;

    if (
      !document ||
      !document.pages ||
      !Array.isArray(document.texts) ||
      !Array.isArray(document.tables) ||
      !Array.isArray(document.pictures)
    ) {
      throw new Error(
        "Invalid Docling response structure"
      );
    }

    // 11. Verify physical page coverage

    const extractedPages = Object.keys(
      document.pages
    )
      .map(Number)
      .sort((a, b) => a - b);

    const expectedPages = Array.from(
      {
        length: endPage - startPage + 1,
      },
      (_, index) => startPage + index
    );

    if (
      JSON.stringify(extractedPages) !==
      JSON.stringify(expectedPages)
    ) {
      throw new Error(
        `Page coverage mismatch. Expected: ${
          expectedPages
        }, received: ${extractedPages}`
      );
    }

    console.log(
      `Pages ${startPage}-${endPage} extracted`
    );

    return result;
  }
}
