import { Router } from "express";
import { upload } from "../middlewares/upload.middleware";
import { emailController } from "../dependencyHandlers/email.dependency";

const router = Router();

router.post(
  "/upload",
  upload.single("file"),
  emailController.uploadEmail
);

router.get(
  "/:emailId/status",
  emailController.getProcessingStatus
);

export default router;