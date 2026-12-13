import { Router } from "express";
import { upload } from "../middlewares/upload.middleware";
import { emailController } from "../dependencyHandlers/email.dependency";
import { createAnswerController, localAnswerAccess } from "../controllers/answer.controller";
import { createEmailPipelineController } from "../controllers/email-pipeline.controller";

const router = Router();
const answers = createAnswerController();
const pipeline = createEmailPipelineController();
router.use(localAnswerAccess);

router.post("/:emailId/ask", answers.ask);
router.get("/:emailId/answers", answers.history);
router.get("/:emailId/answers/:answerId", answers.detail);
router.get("/", pipeline.list);
router.get("/:emailId", pipeline.details);
router.get("/:emailId/status", pipeline.status);
router.get("/:emailId/attachments/:attachmentId/pdf", pipeline.pdf);
router.get("/:emailId/sources/:sourceId", pipeline.source);
router.get("/:emailId/thread-segments/:segmentId", pipeline.thread);

router.post(
  "/upload",
  upload.single("file"),
  emailController.uploadEmail
);

export default router;
