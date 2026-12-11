import express, { type Express } from 'express';
import { resolve } from 'node:path';
import { HealthController } from './controllers/health.controller.js';
import { UploadController } from './controllers/upload.controller.js';
import { LocalQuarantineRepository } from './repositories/local-quarantine.repository.js';
import { createHealthRouter } from './routes/health.routes.js';
import { createUploadRouter } from './routes/upload.routes.js';
import { HealthService } from './services/health.service.js';
import { UploadService } from './services/upload.service.js';

export function createApp(quarantineRoot = resolve(process.cwd(), '.data', 'quarantine')): Express {
  const app = express();
  app.disable('x-powered-by');

  const healthService = new HealthService();
  const healthController = new HealthController(healthService);
  app.use('/api/health', createHealthRouter(healthController));

  const quarantine = new LocalQuarantineRepository(quarantineRoot);
  app.use('/api/cases', createUploadRouter(new UploadController(new UploadService(quarantine))));

  return app;
}
