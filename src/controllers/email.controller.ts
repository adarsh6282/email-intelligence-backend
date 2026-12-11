import { Request, Response, NextFunction } from "express";
import { EmailService } from "../services/email.service";

export class EmailController {
  constructor(
    private readonly emailService: EmailService
  ) {}

  uploadEmail = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const file = req.file;

      if (!file) {
        res.status(400).json({
          success: false,
          message: "EML file is required",
        });
        return;
      }

      if (file.size === 0) {
        res.status(400).json({
          success: false,
          message: "Uploaded file is empty",
        });
        return;
      }

      const result = await this.emailService.uploadEmail(file);

      res.status(202).json({
        success: true,
        message: "Email upload recorded successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  getProcessingStatus = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const { emailId } = req.params;

      const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

      if (
        typeof emailId !== "string" ||
        !uuidPattern.test(emailId)
      ) {
        res.status(400).json({
          success: false,
          message: "Invalid email ID",
        });
        return;
      }

      const result =
        await this.emailService.getProcessingStatus(emailId);

      if (!result) {
        res.status(404).json({
          success: false,
          message: "Email processing job not found",
        });
        return;
      }

      res.status(200).json({
        success: true,
        data: {
          id: result.id,
          emailId: result.emailId,
          status: result.status,
          createdAt: result.createdAt,
          updatedAt: result.updatedAt,
        },
      });
    } catch (error) {
      next(error);
    }
  };
}