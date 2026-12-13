import { ErrorRequestHandler } from "express";
import multer from "multer";
import { InvalidFileTypeError } from "./upload.middleware";

export const errorHandler: ErrorRequestHandler = (
  error,
  req,
  res,
  next
) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error?.type === "entity.parse.failed" || error?.type === "entity.too.large") {
    const tooLarge = error.type === "entity.too.large";
    res.status(tooLarge ? 413 : 400).json({ message: tooLarge ? "Request body too large" : "Invalid JSON request body" });
    return;
  }

  // Multer errors
  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({
        success: false,
        message: "File exceeds the maximum upload size",
      });
      return;
    }

    res.status(400).json({
      success: false,
      message: error.message,
    });
    return;
  }

  // Invalid file extension
  if (error instanceof InvalidFileTypeError) {
    res.status(415).json({
      success: false,
      message: error.message,
    });
    return;
  }

  // Unexpected server errors
  console.error("Server error:", error);

  res.status(500).json({
    success: false,
    message: "Internal server error",
  });
};
