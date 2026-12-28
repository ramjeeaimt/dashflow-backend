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

const SECRET_FIELDS = new Set(['password', 'newPassword', 'otp', 'secret', 'token']);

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

    // Log Request with Body (mask secrets)
    const sanitizedBody = body && typeof body === 'object'
      ? Object.fromEntries(
          Object.entries(body).map(([key, value]) => [key, value && SECRET_FIELDS.has(key) ? '***' : value]),
        )
      : body;

    this.logger.log('\n' + JSON.stringify({ 
      event: 'incoming_request_data', 
      method, 
      originalUrl, 
      requestBody: Object.keys(sanitizedBody || {}).length ? sanitizedBody : undefined 
    }, null, 2));

    return next.handle().pipe(
      tap(() => {
        const responseTime = Date.now() - startTime;
        // Log Response summary without blocking stdout with massive payloads
        this.logger.log('\n' + JSON.stringify({ 
          event: 'outgoing_response_data', 
          method, 
          originalUrl, 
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
