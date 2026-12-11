import type { RequestHandler } from 'express';
import type { HealthStatus } from '../models/health.model.js';
import type { HealthService } from '../services/health.service.js';

export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  readonly getStatus: RequestHandler<object, HealthStatus> = (_request, response) => {
    response.json(this.healthService.getStatus());
  };
}
