import { EmailRepository } from "../repositories/email.repository";
import { EmailService } from "../services/email.service";
import { EmailController } from "../controllers/email.controller";

const emailRepository = new EmailRepository();

const emailService = new EmailService(emailRepository);

export const emailController = new EmailController(
  emailService
);