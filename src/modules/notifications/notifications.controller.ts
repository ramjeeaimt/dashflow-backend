import {
    Controller,
    Get,
    Post,
    Delete,
    Body,
    Param,
    Query,
    UseGuards,
    Request,
    BadRequestException,
} from '@nestjs/common';
import { companyIdOf, isCompanyAdmin, isPlatformAdmin } from '../../common/platform';
import { NotificationsService } from './notifications.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import { sanitizeHtml } from './html-sanitize';

const TYPES = ['email', 'push', 'both', 'realtime'];
const FILTERS = ['all', 'country', 'employees', 'custom', 'clients', 'admin'];
/** Metadata the website may set on a send. Anything else is dropped. */
const META_KEYS = ['type', 'audience', 'sentFrom', 'recipientType', 'templateId', 'priority', 'useCustomHtml', 'customHtml'];

const idList = (value: any): string[] | undefined =>
    Array.isArray(value) ? value.map((v) => String(v ?? '').trim()).filter(Boolean).slice(0, 2000) : undefined;

@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
    constructor(private readonly notificationsService: NotificationsService) { }

    // ─── FCM Token (no permission guard - any authenticated user can register a token) ─
    @Post('fcm-token')
    saveFcmToken(@Request() req, @Body() body: { token: string; platform?: string; deviceId?: string }) {
        return this.notificationsService.saveFcmToken(
            req.user.id,
            body.token,
            body.platform || 'web',
            body.deviceId,
        );
    }

    @Delete('fcm-token')
    removeFcmToken(@Request() req, @Body() body: { token: string }) {
        return this.notificationsService.removeFcmToken(req.user.id, body.token);
    }

    // ─── Send Notification (requires permission) ────────────────────────────────
    @Post('send')
    @UseGuards(AbilitiesGuard)
    @CheckAbilities({ action: Action.Create, subject: 'notification' })
    send(@Request() req, @Body() body: any) {
        const platform = isPlatformAdmin(req.user);
        const companyId = platform
            ? body?.companyId || companyIdOf(req.user)
            : companyIdOf(req.user);
        if (!companyId) throw new BadRequestException('No company selected.');
        const type = String(body?.type || '');
        const recipientFilter = String(body?.recipientFilter || '');
        if (!TYPES.includes(type)) throw new BadRequestException('Unknown notification type.');
        if (!FILTERS.includes(recipientFilter)) throw new BadRequestException('Unknown recipient filter.');
        const title = String(body?.title ?? '').trim();
        const message = String(body?.message ?? '').trim();
        if (!title || !message) throw new BadRequestException('Title and message are required.');

        // Only known fields: no attachments, no excludeUserIds, no stray
        // metadata. The email HTML is cleaned of script before it is sent.
        const meta: Record<string, any> = {};
        const rawMeta = body?.metadata && typeof body.metadata === 'object' ? body.metadata : {};
        for (const key of META_KEYS) {
            if (rawMeta[key] !== undefined && rawMeta[key] !== null) meta[key] = rawMeta[key];
        }
        if (meta.customHtml !== undefined) meta.customHtml = sanitizeHtml(meta.customHtml);
        meta.useCustomHtml = meta.useCustomHtml === true && !!meta.customHtml;
        for (const key of ['type', 'audience', 'sentFrom', 'recipientType', 'templateId', 'priority']) {
            if (meta[key] !== undefined) meta[key] = String(meta[key]).slice(0, 100);
        }

        return this.notificationsService.send(
            {
                title: title.slice(0, 250),
                message,
                type: type as any,
                recipientFilter: recipientFilter as any,
                recipientIds: idList(body?.recipientIds),
                recipientEmails: idList(body?.recipientEmails),
                recipientClientIds: idList(body?.recipientClientIds),
                recipientCountry: body?.recipientCountry ? String(body.recipientCountry) : undefined,
                companyId,
                sentById: req.user.id,
                metadata: meta,
            },
            // Company admins may also email outside addresses (capped per send).
            { fromHttp: true, anyCompany: platform, anyEmail: isCompanyAdmin(req.user) },
        );
    }

    // ─── History ──────────────────────────────────────────────────────────────────
    @Get('history')
    @UseGuards(AbilitiesGuard)
    @CheckAbilities({ action: Action.Read, subject: 'notification' })
    getHistory(@Query('companyId') companyId: string, @Request() req: any) {
        return this.notificationsService.getHistory(this.companyFor(req.user, companyId));
    }

    /** Own company; only a platform admin may pick another with ?companyId. */
    private companyFor(user: any, asked?: string): string {
        const own = companyIdOf(user);
        const companyId = isPlatformAdmin(user) ? asked || own : own;
        if (!companyId) throw new BadRequestException('No company selected.');
        return companyId;
    }

    // ─── Direct User Notifications (SQL Fallback) ─────────────────────────────────
    @Get('mine')
    getMyNotifications(@Request() req) {
        return this.notificationsService.getUserNotifications(req.user.id, companyIdOf(req.user));
    }

    @Get('stats')
    @UseGuards(AbilitiesGuard)
    @CheckAbilities({ action: Action.Read, subject: 'notification' })
    getStats(@Query('companyId') companyId: string, @Request() req: any) {
        return this.notificationsService.getStats(this.companyFor(req.user, companyId));
    }

    // ─── Interaction Logic ──────────────────────────────────────────────────────
    @Post('mark-read')
    markRead(@Request() req, @Body() body: { ids?: string[] } = {}) {
        // No ids: everything. With ids: only those (for example the one clicked).
        const ids = idList(body?.ids)?.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
        if (ids && !ids.length) return { count: 0 };
        return this.notificationsService.markAllAsRead(req.user.id, ids);
    }

    @Delete('clear')
    clearAll(@Request() req) {
        return this.notificationsService.clearAll(req.user.id);
    }
}
