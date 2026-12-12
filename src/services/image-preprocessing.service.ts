import sharp from "sharp";
import { createHash } from "node:crypto";

import { pdfRenderConfig } from "../config/pdf-render";

import type { RenderedPage } from "../types/page-render.types";

import type {
  CropRegion,
  PreprocessingOptions,
  ProcessedImage,
} from "../types/image-preprocessing.types";

export class ImagePreprocessingService {
  async preprocess(
    page: RenderedPage,
    options: PreprocessingOptions = {}
  ): Promise<ProcessedImage> {

    const rotation = options.rotation ?? 0;

    const operations: string[] = [];

    // 1. Validate image integrity

    const originalSha256 = createHash("sha256")
      .update(page.bytes)
      .digest("hex");

    if (originalSha256 !== page.sha256) {
      throw new Error("Original image integrity check failed");
    }

    if (![0, 90, 180, 270].includes(rotation)) {
      throw new Error("Invalid image rotation");
    }

    const inputOptions = {
      limitInputPixels: pdfRenderConfig.maxPixels,
    };

    // 2. Retrieve image metadata

    const metadata = await sharp(
      page.bytes,
      inputOptions
    ).metadata();

    if (
      metadata.format !== "png" ||
      metadata.width !== page.width ||
      metadata.height !== page.height
    ) {
      throw new Error("Invalid rendered image metadata");
    }

    const originalWidth = page.width;
    const originalHeight = page.height;

    // 3. Determine crop region

    const crop: CropRegion = options.crop ?? {
      left: 0,
      top: 0,
      width: originalWidth,
      height: originalHeight,
    };

    this.validateCrop(
      crop,
      originalWidth,
      originalHeight
    );

    let bytes = page.bytes;

    // 4. Crop image

    if (options.crop) {
      bytes = await sharp(bytes, inputOptions)
        .extract(crop)
        .png()
        .toBuffer();

      operations.push("crop");
    }

    // 5. Rotate image

    if (rotation !== 0) {
      bytes = await sharp(bytes, inputOptions)
        .rotate(rotation)
        .png()
        .toBuffer();

      operations.push(`rotate-${rotation}`);
    }

    // 6. Apply optional enhancements

    let pipeline = sharp(bytes, inputOptions);

    if (options.grayscale) {
      pipeline = pipeline.grayscale();

      operations.push("grayscale");
    }

    if (options.enhanceContrast) {
      pipeline = pipeline.normalise();

      operations.push("contrast-normalisation");
    }

    if (options.reduceNoise) {
      pipeline = pipeline.median(3);

      operations.push("median-filter");
    }

    if (
      options.grayscale ||
      options.enhanceContrast ||
      options.reduceNoise
    ) {
      bytes = await pipeline.png().toBuffer();
    }

    // 7. Verify processed image dimensions

    const processedMetadata = await sharp(
      bytes,
      inputOptions
    ).metadata();

    const expectedWidth =
      rotation === 90 || rotation === 270
        ? crop.height
        : crop.width;

    const expectedHeight =
      rotation === 90 || rotation === 270
        ? crop.width
        : crop.height;

    if (
      processedMetadata.width !== expectedWidth ||
      processedMetadata.height !== expectedHeight
    ) {
      throw new Error(
        "Processed image dimension mismatch"
      );
    }

    // 8. Measure brightness and contrast

    const grayscalePreview = await sharp(
      bytes,
      inputOptions
    )
      .toColourspace("b-w")
      .png()
      .toBuffer();

    const stats = await sharp(
      grayscalePreview,
      inputOptions
    ).stats();

    const channel = stats.channels[0];

    if (!channel) {
      throw new Error("Image statistics unavailable");
    }

    // 9. Calculate processed image hash

    const processedSha256 = createHash("sha256")
      .update(bytes)
      .digest("hex");

    return {
      pageNumber: page.pageNumber,

      originalSha256,
      processedSha256,

      originalWidth,
      originalHeight,

      width: expectedWidth,
      height: expectedHeight,

      rotation,
      crop,

      viewportTransform: [...page.viewportTransform],

      operations,

      quality: {
        mean: channel.mean,
        standardDeviation: channel.stdev,
      },

      bytes,
    };
  }

  private validateCrop(
    crop: CropRegion,
    width: number,
    height: number
  ) {
    if (
      ![
        crop.left,
        crop.top,
        crop.width,
        crop.height,
      ].every(Number.isSafeInteger) ||

      crop.left < 0 ||
      crop.top < 0 ||

      crop.width <= 0 ||
      crop.height <= 0 ||

      crop.left + crop.width > width ||
      crop.top + crop.height > height
    ) {
      throw new Error("Invalid crop region");
    }
  }
}