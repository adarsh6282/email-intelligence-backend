import express, { type Express } from 'express';
import { resolve } from 'node:path';
import { HealthController } from './controllers/health.controller.js';
import { EmailController } from './controllers/email.controller.js';
import { EmailRepository } from './repositories/email.repository.js';
import { createHealthRouter } from './routes/health.routes.js';
import { createEmailRouter } from './routes/email.routes.js';
import { HealthService } from './services/health.service.js';
import { EmailService } from './services/email.service.js';

export function createApp(quarantineRoot?: string): Express {
  const app = express();
  app.disable('x-powered-by');

  const healthService = new HealthService();
  const healthController = new HealthController(healthService);
  app.use('/api/health', createHealthRouter(healthController));

  const quarantine = new EmailRepository(
    quarantineRoot ?? resolve(process.cwd(), 'storage', 'quarantine'),
    quarantineRoot === undefined ? resolve(process.cwd(), '.data', 'quarantine') : undefined,
  );
  app.use('/api/cases', createEmailRouter(new EmailController(new EmailService(quarantine))));

  return app;
}
