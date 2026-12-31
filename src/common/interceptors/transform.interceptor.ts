import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
  SetMetadata,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap, map } from 'rxjs/operators';

/**
 * Request bodies are never logged in full: only the method, path and the
 * names of the top-level keys. LOG_REQUEST_BODIES=true (outside production)
 * logs bodies with secrets and bank/ID fields masked at every depth.
 */
const SECRET_KEY = /pass(word)?|otp|secret|token|code|account(number|no)?|ifsc|pan(number)?|aadhaar|gst(number|in)?|salary|bank|cvv|card|args|arguments/i;

function maskDeep(value: any, depth = 0): any {
  if (depth > 6) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => maskDeep(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) && v !== null && v !== undefined && v !== '' ? '***' : maskDeep(v, depth + 1)]),
    );
  }
  return value;
}

const RAW_RESPONSE = 'rawResponse';
/** For endpoints whose reply format is fixed by an outside protocol (JSON-RPC). */
export const RawResponse = () => SetMetadata(RAW_RESPONSE, true);

export interface Response<T> {
  data: T;
  statusCode: number;
  message: string;
}

@Injectable()
export class TransformInterceptor<T>
  implements NestInterceptor<T, Response<T>>
{
  private readonly logger = new Logger(TransformInterceptor.name);

  intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Observable<Response<T>> {
    const ctx = context.switchToHttp();
    const request = ctx.getRequest();
    const response = ctx.getResponse();

    const { method, originalUrl, body, params, query } = request;
    const startTime = Date.now();

    // Log the request: key names only, unless body logging is switched on.
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
    const fullBodies =
      String(process.env.LOG_REQUEST_BODIES || '').toLowerCase() === 'true' &&
      process.env.NODE_ENV !== 'production';
    const path = String(originalUrl || '').split('?')[0];

    this.logger.log('\n' + JSON.stringify({
      event: 'incoming_request_data',
      method,
      originalUrl: path,
      ...(fullBodies
        ? { requestBody: keys.length ? maskDeep(body) : undefined }
        : { bodyKeys: keys.length ? keys : undefined }),
    }, null, 2));

    return next.handle().pipe(
      tap(() => {
        const responseTime = Date.now() - startTime;
        // Log Response summary without blocking stdout with massive payloads
        this.logger.log('\n' + JSON.stringify({ 
          event: 'outgoing_response_data',
          method,
          originalUrl: path,
          statusCode: response.statusCode, 
          responseTimeMs: responseTime, 
        }, null, 2));
      }),
      map((data) =>
        Reflect.getMetadata(RAW_RESPONSE, context.getHandler())
          ? data
          : { data, statusCode: response.statusCode, message: 'Success' },
      ),
    );
  }
}
