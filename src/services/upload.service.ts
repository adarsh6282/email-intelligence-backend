import { maxEmlBytes, UploadError } from '../models/case.model.js';
import type { LocalQuarantineRepository } from '../repositories/local-quarantine.repository.js';

const maxHeaderBytes = 128 * 1024;

export class UploadService {
  constructor(private readonly repository: LocalQuarantineRepository) {}

  receive(body: AsyncIterable<Buffer>, declaredLength?: string) {
    if (declaredLength !== undefined && Number(declaredLength) > maxEmlBytes) {
      throw new UploadError(413, 'The EML exceeds the 64 MiB upload limit.');
    }

    let byteLength = 0;
    let header = '';
    let headerValidated = false;

    return this.repository.save(body, (chunk) => {
      byteLength += chunk.length;
      if (byteLength > maxEmlBytes) throw new UploadError(413, 'The EML exceeds the 64 MiB upload limit.');
      if (headerValidated) return;

      const remaining = maxHeaderBytes - header.length;
      header += chunk.subarray(0, remaining).toString('latin1');
      const separator = /\r?\n\r?\n/.exec(header);
      if (separator) {
        const fields = header.slice(0, separator.index);
        if (!/^(?:from|date|subject|message-id|mime-version):/im.test(fields) ||
            !/^[!-9;-~]+:/.test(fields) || fields.includes('\0')) {
          throw new UploadError(422, 'The upload does not contain an EML header.');
        }
        headerValidated = true;
        header = '';
      } else if (header.length >= maxHeaderBytes) {
        throw new UploadError(422, 'The upload does not contain a supported EML header.');
      }
    }, () => {
      if (!headerValidated) throw new UploadError(422, 'The upload does not contain a complete EML header.');
    });
  }

  find(id: string) {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) return undefined;
    return this.repository.find(id);
  }
}
