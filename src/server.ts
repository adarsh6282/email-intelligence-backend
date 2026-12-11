import 'dotenv/config';
import { z } from 'zod';
import { createApp } from './app.js';

const port = z.coerce.number().int().min(1).max(65535).parse(process.env.PORT ?? 3000);

createApp().listen(port, '127.0.0.1', () => {
  console.log(`Email-to-Answer API listening at http://127.0.0.1:${port}`);
});
