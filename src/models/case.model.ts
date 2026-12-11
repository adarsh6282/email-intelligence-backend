export const maxEmlBytes = 64 * 1024 * 1024;

export interface UploadedCase {
  id: string;
  sha256: string;
  byteLength: number;
  status: 'quarantined';
  scanStatus: 'pending';
}

export class UploadError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}
