import type { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { loadAndValidateEnv } from './config/env';
import {
  attachRequestIdMiddleware,
  SafeGlobalExceptionFilter,
} from './common/http-hardening';

const MAX_FORM_BODY_BYTES = 16 * 1024;

export function configureApp(app: INestApplication): void {
  const env = loadAndValidateEnv();
  app.use(helmet());
  app.use(cookieParser());
  app.use(attachRequestIdMiddleware);
  app.useGlobalFilters(new SafeGlobalExceptionFilter());

  app.enableCors({
    origin: [env.APP_BASE_URL, 'http://localhost:3000'],
    credentials: true,
  });

  // Preserve raw body for strict form-encoded PayIN API and provider callback HMAC checks
  app.use(
    express.json({
      limit: '256kb',
      verify: (req: Request & { rawBodyString?: string }, _res, buf) => {
        req.rawBodyString = buf.toString('utf8');
      },
    }),
  );

  app.use((req: Request & { rawBodyString?: string }, res: Response, next: NextFunction) => {
    const ct = (req.headers['content-type'] ?? '').toLowerCase();
    if (ct.startsWith('application/x-www-form-urlencoded')) {
      const chunks: Buffer[] = [];
      let total = 0;
      let exceeded = false;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_FORM_BODY_BYTES) {
          exceeded = true;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (exceeded) {
          res.status(413).json({
            status: false,
            message: 'Request payload exceeds maximum allowed size',
          });
          return;
        }
        req.rawBodyString = Buffer.concat(chunks).toString('utf8');
        next();
      });
      req.on('error', () => {
        res.status(400).json({ status: false, message: 'Malformed request body' });
      });
      return;
    }
    next();
  });
}
