import type { RequestHandler } from 'express';
import { UploadError } from '../models/case.model.js';
import type { UploadService } from '../services/upload.service.js';

export class UploadController {
  constructor(private readonly service: UploadService) {}

  readonly create: RequestHandler = async (request, response) => {
    if (!request.is('message/rfc822') && !request.is('application/octet-stream')) {
      response.status(415).json({ error: 'Upload the original EML as the request body.' });
      return;
    }

    try {
      // Keep the HTTP stream open long enough to return a controlled rejection on size violations.
      const record = await this.service.receive(request.iterator({ destroyOnReturn: false }), request.get('content-length'));
      response.location(`/api/cases/${record.id}`).status(202).json(record);
    } catch (error) {
      if (!(error instanceof UploadError)) throw error;
      request.resume();
      response.status(error.statusCode).json({ error: error.message });
    }
  };

  readonly status: RequestHandler<{ id: string }> = async (request, response) => {
    const record = await this.service.find(request.params.id);
    if (!record) {
      response.status(404).json({ error: 'Upload not found.' });
      return;
    }
    response.json(record);
  };
}
