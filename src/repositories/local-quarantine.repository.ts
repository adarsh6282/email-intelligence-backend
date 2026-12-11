import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UploadedCase } from '../models/case.model.js';

export class LocalQuarantineRepository {
  constructor(private readonly root: string) {}

  async save(body: AsyncIterable<Buffer>, inspect: (chunk: Buffer) => void, finish: () => void) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const staging = join(this.root, `.${id}.upload`);
    await mkdir(staging, { mode: 0o700 });

    try {
      const digest = createHash('sha256');
      const message = join(staging, 'original.eml');
      const handle = await open(message, 'wx', 0o600);
      let byteLength = 0;
      try {
        for await (const chunk of body) {
          inspect(chunk);
          digest.update(chunk);
          let offset = 0;
          while (offset < chunk.length) {
            const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
            if (bytesWritten === 0) throw new Error('Unable to write quarantined bytes');
            offset += bytesWritten;
          }
          byteLength += chunk.length;
        }
        finish();
        await handle.sync();
      } finally {
        await handle.close();
      }

      const sha256 = digest.digest('hex');
      const storedDigest = createHash('sha256');
      for await (const chunk of createReadStream(message)) storedDigest.update(chunk);
      if (storedDigest.digest('hex') !== sha256) throw new Error('Quarantine readback failed');

      const record: UploadedCase = { id, sha256, byteLength, status: 'quarantined', scanStatus: 'pending' };
      await writeFile(join(staging, 'case.json'), JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
      await rename(staging, join(this.root, id));
      return record;
    } catch (error) {
      await rm(join(staging, 'original.eml'), { force: true });
      await rm(join(staging, 'case.json'), { force: true });
      await rmdir(staging);
      throw error;
    }
  }

  async find(id: string): Promise<UploadedCase | undefined> {
    try {
      return JSON.parse(await readFile(join(this.root, id, 'case.json'), 'utf8')) as UploadedCase;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
}
