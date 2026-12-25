import { randomUUID } from 'node:crypto';
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

const SAFE_REQ_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

export function attachRequestIdMiddleware(
  req: Request & { requestId?: string },
  res: Response,
  next: NextFunction,
): void {
  const incoming = req.headers['x-request-id'];
  const candidate = Array.isArray(incoming) ? incoming[0] : incoming;
  const reqId =
    typeof candidate === 'string' && SAFE_REQ_ID_RE.test(candidate)
      ? candidate
      : randomUUID();
  req.requestId = reqId;
  res.setHeader('X-Request-Id', reqId);
  next();
}

/**
 * Prevents stack traces, Prisma errors, SQL identifiers, or secrets from ever leaking to clients.
 * Preserves legacy {"status": false, "message": "..."} JSON shape on public PayIN endpoints.
 */
@Catch()
export class SafeGlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { requestId?: string }>();

    const isPayinLegacy =
      req.path === '/api/create-order' || req.path === '/api/check-order-status';

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let safeMessage = 'Internal server error';
    let extraPayload: Record<string, unknown> = {};

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        safeMessage = body;
      } else if (body && typeof body === 'object') {
        const obj = body as Record<string, unknown>;
        if (typeof obj.message === 'string') {
          safeMessage = obj.message;
        } else if (Array.isArray(obj.message) && typeof obj.message[0] === 'string') {
          safeMessage = obj.message[0];
        }
        if (typeof obj.supported === 'boolean') {
          extraPayload = {
            supported: obj.supported,
            errorCategory: obj.errorCategory,
          };
        }
      }
    } else if (process.env.NODE_ENV !== 'test') {
      console.error(
        JSON.stringify({
          level: 'error',
          requestId: req.requestId ?? null,
          path: req.path,
          method: req.method,
          errorName: exception instanceof Error ? exception.name : 'UnknownError',
        }),
      );
    }

    if (isPayinLegacy) {
      res.status(statusCode).json({
        status: false,
        message: statusCode >= 500 ? 'Unable to process payment request' : safeMessage,
      });
      return;
    }

    res.status(statusCode).json({
      statusCode,
      message: statusCode >= 500 ? 'Internal server error' : safeMessage,
      requestId: req.requestId ?? null,
      ...extraPayload,
    });
  }
}
