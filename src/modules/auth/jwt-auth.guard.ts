import { ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { isPlatformAdmin } from '../../common/platform';
import { subscriptionState } from '../../common/plans';

// Still allowed once a subscription has run out, so people can sign in and out,
// read notifications, and the admin can see and renew the subscription.
// Matched against the path only (no query string), from its start.
const ALWAYS_WRITABLE = [
  /^(\/api)?\/auth\//,
  /^(\/api)?\/system-company\/me\/subscription(\/|$)/,
  /^(\/api)?\/notifications(\/|$)/,
];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * JWT authentication plus the workspace's standing:
 *  - a blocked or deleted company loses access entirely;
 *  - once a subscription (or trial) has ended and its grace days are over, the
 *    workspace is read-only until a package is activated again.
 * Platform admins are never limited.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const ok = (await super.canActivate(context)) as boolean;
    if (!ok) return false;

    const req = context.switchToHttp().getRequest();
    const user = req.user;
    const company = user?.company;
    if (!company || isPlatformAdmin(user)) return true;

    if (company.status === 'blocked' || company.isDeleted) {
      throw new HttpException(
        { message: 'This workspace has been suspended. Please contact support.', error: 'COMPANY_BLOCKED' },
        HttpStatus.FORBIDDEN,
      );
    }

    // The query string is not part of the route: "?x=/notifications" must not unlock writes.
    const url = String(req.originalUrl || req.url || '').split('?')[0].split('#')[0];
    if (!READ_METHODS.has(req.method) && !ALWAYS_WRITABLE.some((re) => re.test(url))) {
      const state = subscriptionState(company);
      if (state.locked) {
        throw new HttpException(
          {
            message:
              state.plan.id === 'trial'
                ? 'Your free trial has ended, so the workspace is read-only. An admin can activate a package on the Subscription page.'
                : 'Your subscription has ended, so the workspace is read-only. An admin can renew it on the Subscription page.',
            error: 'SUBSCRIPTION_EXPIRED',
          },
          HttpStatus.PAYMENT_REQUIRED,
        );
      }
    }
    return true;
  }
}
