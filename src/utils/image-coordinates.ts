import type {
  ProcessedImage,
} from "../types/image-preprocessing.types";

export function mapToOriginalImage(
  x: number,
  y: number,
  image: Pick<ProcessedImage, "crop" | "rotation">
) {
  const { crop, rotation } = image;

  let originalX: number;
  let originalY: number;

  switch (rotation) {
    case 0:
      originalX = x;
      originalY = y;
      break;

    case 90:
      originalX = y;
      originalY = crop.height - x;
      break;

    case 180:
      originalX = crop.width - x;
      originalY = crop.height - y;
      break;

    case 270:
      originalX = crop.width - y;
      originalY = x;
      break;
  }

  return {
    x: originalX + crop.left,
    y: originalY + crop.top,
  };
}

export function mapToPdfCoordinates(
  x: number,
  y: number,
  image: Pick<ProcessedImage, "crop" | "rotation" | "viewportTransform">
) {
  const original = mapToOriginalImage(
    x,
    y,
    image
  );

  const transform = image.viewportTransform;

  if (
    transform.length !== 6 ||
    !transform.every(Number.isFinite)
  ) {
    throw new Error("Invalid viewport transformation");
  }

  const a = transform[0]!;
  const b = transform[1]!;
  const c = transform[2]!;
  const d = transform[3]!;
  const e = transform[4]!;
  const f = transform[5]!;

  const determinant = a * d - b * c;

  if (determinant === 0) {
    throw new Error("Invalid transformation");
  }

  const translatedX = original.x - e;
  const translatedY = original.y - f;

  return {
    x:
      (d * translatedX - c * translatedY) /
      determinant,

    y:
      (-b * translatedX + a * translatedY) /
      determinant,
  };
}
