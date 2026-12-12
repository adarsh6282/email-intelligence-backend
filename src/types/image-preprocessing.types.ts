export type ImageRotation = 0 | 90 | 180 | 270;

export interface CropRegion {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PreprocessingOptions {
  rotation?: ImageRotation;
  grayscale?: boolean;
  enhanceContrast?: boolean;
  reduceNoise?: boolean;
  crop?: CropRegion;
}

export interface ProcessedImage {
  pageNumber: number;

  originalSha256: string;
  processedSha256: string;

  originalWidth: number;
  originalHeight: number;

  width: number;
  height: number;

  rotation: ImageRotation;
  crop: CropRegion;

  viewportTransform: number[];

  operations: string[];

  quality: {
    mean: number;
    standardDeviation: number;
  };

  bytes: Buffer;
}