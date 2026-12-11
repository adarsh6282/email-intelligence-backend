import { Router } from 'express';
import type { UploadController } from '../controllers/upload.controller.js';

export function createUploadRouter(controller: UploadController): Router {
  const router = Router();
  router.post('/', controller.create);
  router.get('/:id', controller.status);
  return router;
}
