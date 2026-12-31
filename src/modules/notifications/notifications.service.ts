import {
    Injectable,
    Logger,
    BadRequestException,
    OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { MailerService } from '@nestjs-modules/mailer';
import { Notification } from './entities/notification.entity';
import { FcmToken } from './entities/fcm-token.entity';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { Client } from '../clients/client.entity';
import { ConfigService } from '@nestjs/config';
import * as admin from 'firebase-admin';
import { firestore, messaging } from '../../config/firebase.config';
import { NotificationsGateway } from './notifications.gateway';
import { getEmailLayout } from './email-templates/email-layout.template';
import { getSpecializedContent } from './email-templates/email-content.template';

export interface SendNotificationDto {
    title: string;
    message: string;
    type: 'email' | 'push' | 'both' | 'realtime';
    recipientFilter: 'all' | 'country' | 'employees' | 'custom' | 'clients' | 'admin';
    recipientIds?: string[];
    recipientEmails?: string[];
    recipientClientIds?: string[];
    recipientCountry?: string;
    companyId: string;
    sentById?: string;
    metadata?: any;
    attachments?: { filename: string; content: Buffer | string; contentType?: string }[];
    /** Internal callers only: never notify these users (for example the person who acted). */
    excludeUserIds?: string[];
}

/** Where a send came from. Internal callers (services) pass nothing. */
export interface SendOptions {
    /** The request came through POST /notifications/send. */
    fromHttp?: boolean;
    /** The sender runs the platform, so recipients outside the company are allowed. */
    anyCompany?: boolean;
    /** The sender is a company admin: typed emails may go outside the company (capped). */
    anyEmail?: boolean;
}

/** Most typed addresses outside the company one send may reach (stops spam). */
export const MAX_OUTSIDE_EMAILS = 50;

/** One row of GET /notifications/mine: the caller's own view only. */
export interface MyNotification {
    id: string;
    title: string;
    message: string;
    type: string;
    createdAt: Date;
    metadata: Record<string, any>;
    read: boolean;
    readAt: Date | null;
}

/** Metadata keys that never leave the server in a user's own list or a live event. */
const PRIVATE_META_KEYS = new Set([
    'password',
    'customhtml',
    'usecustomhtml',
    'html',
    'attachments',
    'netsalary',
    'grosssalary',
    'basicsalary',
    'salary',
    'recipientemails',
    'recipientids',
    'emails',
]);

/** Small keys that may travel in a push payload (FCM data must stay under 4 KB). */
const PUSH_META_KEYS = [
    'type', 'kind', 'priority', 'severity', 'link', 'url', 'route', 'screen',
    'taskId', 'projectId', 'channelId', 'leaveId', 'payrollId', 'expenseId', 'documentId',
    'employeeId', 'notificationId', 'actorUserId', 'selfAction', 'status', 'month', 'year',
];

/** Role names that receive the 'admin' alerts of their company. */
const ADMIN_ROLE_NAMES = [
    'admin', 'super admin', 'superadmin', 'administrator', 'owner',
    'hr', 'hr manager', 'hr admin', 'ceo', 'founder', 'ceo & founder',
];

/** Firestore takes at most 500 writes per batch. */
const FIRESTORE_BATCH = 500;

/** How many emails go out at the same time. */
const EMAIL_PARALLEL = 5;

@Injectable()
export class NotificationsService implements OnModuleInit {
    private readonly logger = new Logger(NotificationsService.name);
    private firestore = firestore;

    constructor(
        @InjectRepository(Notification)
        private readonly notificationRepo: Repository<Notification>,
        @InjectRepository(FcmToken)
        private readonly fcmTokenRepo: Repository<FcmToken>,
        @InjectRepository(Employee)
        private readonly employeeRepo: Repository<Employee>,
        @InjectRepository(User)
        private readonly userRepo: Repository<User>,
        @InjectRepository(Client)
        private readonly clientRepo: Repository<Client>,
        private readonly mailerService: MailerService,
        private readonly configService: ConfigService,
        private readonly gateway: NotificationsGateway,
    ) { }

    onModuleInit() {
        // Firebase is now globally initialized in src/config/firebase.config.ts
        this.logger.log(`NotificationsService initialized (Firestore copies ${this.firestoreOn ? 'on' : 'off'})`);
    }

    /**
     * Nothing on the website or the phone app reads the Firestore
     * `notifications` collection (both use GET /notifications/mine), so the
     * copies are off unless NOTIFICATIONS_FIRESTORE_SYNC=true.
     */
    private get firestoreOn(): boolean {
        return !!this.firestore && this.configService.get('NOTIFICATIONS_FIRESTORE_SYNC') === 'true';
    }

    // ─── FCM Token Management ────────────────────────────────────────────────────

    async saveFcmToken(userId: string, token: string, platform = 'web', deviceId?: string) {
        const clean = String(token || '').trim();
        if (!clean) return null;

        // A registration token belongs to one install. Keep every device, and
        // move the row when the same phone signs into a different account.
        const byToken = await this.fcmTokenRepo.findOne({ where: { token: clean } });
        if (byToken) {
            byToken.userId = userId;
            byToken.platform = platform || byToken.platform;
            if (deviceId) byToken.deviceId = deviceId;
            return this.fcmTokenRepo.save(byToken);
        }
        if (deviceId) {
            const byDevice = await this.fcmTokenRepo.findOne({ where: { userId, deviceId } });
            if (byDevice) {
                byDevice.token = clean;
                byDevice.platform = platform || byDevice.platform;
                return this.fcmTokenRepo.save(byDevice);
            }
        }
        return this.fcmTokenRepo.save(
            this.fcmTokenRepo.create({ userId, token: clean, platform: platform || 'web', deviceId }),
        );
    }

    async removeFcmToken(userId: string, token: string) {
        await this.fcmTokenRepo.delete({ userId, token });
    }

    async getUserFcmTokens(userId: string): Promise<FcmToken[]> {
        return this.fcmTokenRepo.find({ where: { userId } });
    }

    // ─── Send Notification to Firestore (Real-time) ─────────────────────────────

    private async sendToFirestore(userIds: string[], title: string, message: string, metadata: any = {}) {
        if (!this.firestoreOn) return;

        const timestamp = admin.firestore.FieldValue.serverTimestamp();

        // Sanitize metadata to remove any undefined properties and strip custom prototypes (TypeORM entities)
        let cleanMetadata = {};
        try {
            cleanMetadata = metadata ? JSON.parse(JSON.stringify(metadata)) : {};
        } catch (e) {
            this.logger.warn(`Failed to parse metadata for Firestore: ${e.message}`);
        }

        const targets = userIds.filter(Boolean);
        for (let start = 0; start < targets.length; start += FIRESTORE_BATCH) {
            const batch = this.firestore.batch();
            for (const userId of targets.slice(start, start + FIRESTORE_BATCH)) {
                const docRef = this.firestore.collection('notifications').doc();
                // Metadata first, so it can never replace the real title or message.
                batch.set(docRef, {
                    type: 'system',
                    priority: 'medium',
                    ...cleanMetadata,
                    userId,
                    title,
                    message,
                    read: false,
                    timestamp,
                });
            }
            try {
                await batch.commit();
            } catch (error) {
                this.logger.error(`[FirestoreSync] Failed to commit Firestore batch: ${error.message}`);
            }
        }
        this.logger.log(`[FirestoreSync] Wrote ${targets.length} notification doc(s).`);
    }

    /** Runs a Firestore batch per 500 docs (one batch over 500 fails as a whole). */
    private async firestoreChunks(
        docs: admin.firestore.QueryDocumentSnapshot[],
        apply: (batch: admin.firestore.WriteBatch, doc: admin.firestore.QueryDocumentSnapshot) => void,
    ) {
        for (let start = 0; start < docs.length; start += FIRESTORE_BATCH) {
            const batch = this.firestore.batch();
            docs.slice(start, start + FIRESTORE_BATCH).forEach((doc) => apply(batch, doc));
            await batch.commit();
        }
    }

    // ─── FCM Push Notifications ──────────────────────────────────────────────────

    private async sendPushNotifications(userIds: string[], title: string, message: string, metadata: any = {}) {
        // One IN() query for all recipients instead of one query per user
        const userTokens = userIds.length
            ? await this.fcmTokenRepo.find({ where: { userId: In(userIds), user: { isActive: true } } })
            : [];
        const tokens: string[] = userTokens.map(t => t.token);

        if (tokens.length === 0) {
            this.logger.debug('No FCM tokens found for the targeted users. Skipping push notification.');
            return;
        }

        // Only small, known keys: FCM data over 4 KB makes the whole push fail.
        const cleanMetadata: Record<string, string> = {};
        if (metadata) {
            for (const key of PUSH_META_KEYS) {
                const value = metadata[key];
                if (value === undefined || value === null || typeof value === 'object') continue;
                const text = String(value);
                if (text.length <= 200) cleanMetadata[key] = text;
            }
        }

        const tone = this.alertTone(metadata);
        cleanMetadata.kind = 'arrival';
        cleanMetadata.overlay = '1';
        cleanMetadata.tone = tone;
        cleanMetadata.title = title.slice(0, 200);
        cleanMetadata.body = message.slice(0, 1000);

        const android = userTokens.filter((row) => row.platform === 'android').map((row) => row.token);
        const ios = userTokens.filter((row) => row.platform === 'ios').map((row) => row.token);
        const other = userTokens
            .filter((row) => row.platform !== 'android' && row.platform !== 'ios')
            .map((row) => row.token);

        // Android is data-only so the app can ring the matching sound, vibrate,
        // and draw the overlay even when the process was closed.
        if (android.length) {
            await this.multicast({
                tokens: android,
                data: cleanMetadata,
                android: { priority: 'high', ttl: 60 * 60 * 1000 },
            });
        }
        if (ios.length) {
            await this.multicast({
                tokens: ios,
                data: cleanMetadata,
                notification: { title, body: message },
                apns: {
                    headers: { 'apns-priority': '10', 'apns-push-type': 'alert' },
                    payload: { aps: { sound: `tone_${tone}.wav`, badge: 1 } },
                },
            });
        }
        // Web is data-only: the service worker shows it only when no Dashflow
        // tab is visible (a visible tab already toasts), so no double alert.
        if (other.length) {
            await this.multicast({
                tokens: other,
                data: cleanMetadata,
            });
        }
    }

    /** Which ringtone the phone should use for this push. */
    private alertTone(metadata: any): 'payslip' | 'task' | 'general' {
        const type = `${metadata?.type || ''} ${metadata?.kind || ''}`.toUpperCase();
        if (/PAYROLL|PAYSLIP|SALARY/.test(type)) return 'payslip';
        if (/TASK/.test(type)) return 'task';
        return 'general';
    }

    /**
     * Repeating task alarm. Data-only on Android so the app can show a popup
     * that keeps ringing. iOS gets a visible alert because a data-only push
     * is not shown when the app is closed. No email and no history row —
     * this fires every couple of minutes until the task is finished.
     */
    async sendTaskAlarm(
        userId: string,
        payload: { title: string; body: string; count: number; taskId: string; taskIds: string[] },
        options?: { inbox?: boolean },
    ): Promise<void> {
        const data: Record<string, string> = {
            kind: 'task-alarm',
            action: 'ring',
            userId,
            taskId: payload.taskId,
            taskIds: payload.taskIds.join(','),
            count: String(payload.count),
            title: payload.title,
            body: payload.body,
            sentAt: String(Date.now()),
        };
        await this.pushToDevices(userId, data, {
            title: payload.title,
            body: payload.body,
            badge: payload.count,
            alertOnIos: true,
            ttlMs: 2 * 60 * 1000,
        });
        if (options?.inbox) await this.upsertAlarmInbox(userId, payload.title, payload.body, payload.taskId);
    }

    /** Tells every device to silence the task alarm. */
    async stopTaskAlarm(userId: string): Promise<void> {
        await this.pushToDevices(userId, {
            kind: 'task-alarm',
            action: 'stop',
            userId,
            sentAt: String(Date.now()),
        }, { alertOnIos: false, ttlMs: 24 * 60 * 60 * 1000 });
        if (!this.firestoreOn) return;
        await this.firestore
            .collection('notifications')
            .doc(`task-alarm-${userId}`)
            .delete()
            .catch((err) => this.logger.warn(`Alarm inbox clear failed: ${err?.message}`));
    }

    private async upsertAlarmInbox(userId: string, title: string, message: string, taskId: string) {
        if (!this.firestoreOn) return;
        try {
            await this.firestore.collection('notifications').doc(`task-alarm-${userId}`).set({
                userId,
                title,
                message,
                read: false,
                type: 'TASK_ALARM',
                taskId,
                timestamp: admin.firestore.FieldValue.serverTimestamp(),
            }, { merge: true });
        } catch (err) {
            this.logger.warn(`Alarm inbox update failed: ${err?.message}`);
        }
    }

    /**
     * Chat message push: no inbox row and no email. Android gets a normal
     * high-priority notification; iOS a standard alert with the default sound.
     */
    async sendChatPush(
        userIds: string[],
        title: string,
        body: string,
        data: Record<string, string>,
    ): Promise<void> {
        if (!userIds.length) return;
        const rows = await this.fcmTokenRepo.find({ where: { userId: In(userIds), user: { isActive: true } } });
        const payload: Record<string, string> = { ...data, title, body };
        // One stacked notification per conversation (project chat or team chat channel).
        const thread = `chat-${data.projectId || data.channelId || ''}`;
        const android = rows.filter((row) => row.platform === 'android').map((row) => row.token);
        const others = rows.filter((row) => row.platform !== 'android').map((row) => row.token);
        if (android.length) {
            await this.multicast({
                tokens: android,
                data: payload,
                notification: { title, body },
                android: {
                    priority: 'high',
                    ttl: 24 * 60 * 60 * 1000,
                    notification: { channelId: 'dashflow_alerts', tag: thread },
                },
            });
        }
        if (others.length) {
            await this.multicast({
                tokens: others,
                data: payload,
                notification: { title, body },
                apns: {
                    headers: { 'apns-priority': '10', 'apns-push-type': 'alert' },
                    payload: { aps: { sound: 'default', threadId: thread } },
                },
            });
        }
    }

    private async pushToDevices(
        userId: string,
        data: Record<string, string>,
        options: { title?: string; body?: string; badge?: number; alertOnIos: boolean; ttlMs: number },
    ) {
        const where: any = { userId };
        // A "stop" must still reach the devices of someone just deactivated.
        if (data.action !== 'stop') where.user = { isActive: true };
        const rows = await this.fcmTokenRepo.find({ where });
        const android = rows.filter((row) => row.platform === 'android').map((row) => row.token);
        const ios = rows.filter((row) => row.platform === 'ios').map((row) => row.token);
        if (android.length) {
            await this.multicast({
                tokens: android,
                data,
                android: { priority: 'high', ttl: options.ttlMs, collapseKey: 'task-alarm' },
            });
        }
        if (ios.length && options.alertOnIos) {
            await this.multicast({
                tokens: ios,
                data,
                notification: { title: options.title || 'Task reminder', body: options.body || '' },
                apns: {
                    headers: {
                        'apns-priority': '10',
                        'apns-collapse-id': 'task-alarm',
                        'apns-push-type': 'alert',
                    },
                    payload: {
                        aps: {
                            sound: 'tone_alarm.wav',
                            badge: options.badge || 1,
                        },
                    },
                },
            });
        } else if (ios.length) {
            await this.multicast({
                tokens: ios,
                data,
                apns: {
                    headers: {
                        'apns-priority': '5',
                        'apns-push-type': 'background',
                        'apns-collapse-id': 'task-alarm',
                    },
                    payload: { aps: { contentAvailable: true } },
                },
            });
        }
    }

    private async multicast(message: admin.messaging.MulticastMessage): Promise<void> {
        if (!message.tokens?.length) return;
        try {
            const response = await messaging.sendEachForMulticast(message);
            const dead: string[] = [];
            response.responses.forEach((res, index) => {
                if (res.success) return;
                const code = res.error?.code || '';
                if (
                    code === 'messaging/registration-token-not-registered' ||
                    code === 'messaging/invalid-registration-token'
                ) {
                    dead.push(message.tokens[index]);
                }
            });
            if (dead.length) {
                await this.fcmTokenRepo.delete({ token: In(dead) });
                this.logger.warn(`[FCM] Removed ${dead.length} expired token(s).`);
            }
            this.logger.log(`[FCM] Success: ${response.successCount}, Failure: ${response.failureCount}`);
        } catch (error) {
            this.logger.error(`[FCM] Failed to send push notifications: ${error.message}`);
        }
    }

    // ─── Email Templates ─────────────────────────────────────────────────────────

    private getEmailTemplate(type: string, title: string, message: string, metadata: any = {}): string {
        const appUrl = String(
            this.configService.get('FRONTEND_URL') || 'https://dashflow-frontend.vercel.app',
        ).replace(/\/+$/, '');
        const content = getSpecializedContent(type, title, message, metadata, appUrl);
        return getEmailLayout(title, content);
    }


    /**
     * Users (by id) who belong to the company: their main company, an extra
     * company they were added to, or an employee row there. A platform sender
     * may reach anyone.
     */
    private async companyUsers(ids: string[] | undefined, companyId: string, anyCompany = false): Promise<User[]> {
        const clean = [...new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean))];
        if (!clean.length) return [];
        if (anyCompany) return this.userRepo.find({ where: { id: In(clean) } });
        if (!companyId) return [];
        const members = await this.userRepo
            .createQueryBuilder('user')
            .leftJoin('user.company', 'main')
            .leftJoin('user.companies', 'extra')
            .where('user.id IN (:...ids)', { ids: clean })
            .andWhere('(main.id = :companyId OR extra.id = :companyId)', { companyId })
            .getMany();
        const found = new Set(members.map((u) => u.id));
        const rest = clean.filter((id) => !found.has(id));
        if (rest.length) {
            const staff = await this.employeeRepo.find({
                where: { userId: In(rest), companyId },
                relations: ['user'],
            });
            for (const emp of staff) {
                if (emp.user && !found.has(emp.user.id)) {
                    found.add(emp.user.id);
                    members.push(emp.user);
                }
            }
        }
        const dropped = clean.length - members.length;
        if (dropped > 0) this.logger.warn(`Dropped ${dropped} recipient id(s) outside company ${companyId}`);
        return members;
    }

    /**
     * Addresses typed in the website: most senders may only reach the
     * company's own employees or clients. A company admin or platform admin
     * may also type outside addresses, at most MAX_OUTSIDE_EMAILS per send.
     * Internal callers (payslip copies, alert emails) are trusted.
     */
    private async allowedEmails(dto: SendNotificationDto, options: SendOptions): Promise<string[]> {
        const asked = [...new Set((dto.recipientEmails || []).map((e) => String(e || '').trim()).filter(Boolean))];
        if (!asked.length || !options.fromHttp) return asked;
        const lower = asked.map((e) => e.toLowerCase());
        const known = new Set<string>();
        const staff = await this.employeeRepo
            .createQueryBuilder('emp')
            .innerJoin('emp.user', 'user')
            .select('LOWER(user.email)', 'email')
            .where('emp.companyId = :companyId', { companyId: dto.companyId })
            .andWhere('LOWER(user.email) IN (:...emails)', { emails: lower })
            .getRawMany();
        staff.forEach((row) => row?.email && known.add(String(row.email)));
        const clients = await this.clientRepo
            .createQueryBuilder('client')
            .select('LOWER(client.email)', 'email')
            .where('client.companyId = :companyId', { companyId: dto.companyId })
            .andWhere('LOWER(client.email) IN (:...emails)', { emails: lower })
            .getRawMany();
        clients.forEach((row) => row?.email && known.add(String(row.email)));
        const outside = asked.filter((e) => !known.has(e.toLowerCase()));
        if (!outside.length) return asked;
        if (!options.anyCompany && !options.anyEmail) {
            throw new BadRequestException(
                `Emails can only go to this company's employees or clients. Not allowed: ${outside.join(', ')}`,
            );
        }
        if (outside.length > MAX_OUTSIDE_EMAILS) {
            throw new BadRequestException(
                `At most ${MAX_OUTSIDE_EMAILS} addresses outside the company per send (this one has ${outside.length}).`,
            );
        }
        return asked;
    }

    private async resolveRecipients(
        dto: SendNotificationDto,
        options: SendOptions = {},
    ): Promise<{ emails: string[]; userIds: string[] }> {
        const emails: string[] = await this.allowedEmails(dto, options);
        const userIds: string[] = [];
        // Extra named people on top of a group filter (for example finance
        // alert users with 'admin'): only those inside the company.
        if (
            dto.recipientIds?.length &&
            !['employees', 'clients', 'custom'].includes(dto.recipientFilter)
        ) {
            const extra = await this.companyUsers(dto.recipientIds, dto.companyId, options.anyCompany);
            userIds.push(...extra.map((u) => u.id));
        }

        if (dto.recipientFilter === 'all') {
            const employees = await this.employeeRepo.find({
                where: { companyId: dto.companyId, status: 'active' },
                relations: ['user'],
            });
            for (const emp of employees) {
                if (emp.user?.email) emails.push(emp.user.email);
                if (emp.userId) userIds.push(emp.userId);
            }
            const clients = await this.clientRepo.find({
                where: { companyId: dto.companyId },
            });
            for (const client of clients) {
                if (client.email) emails.push(client.email);
            }
        } else if (dto.recipientFilter === 'country') {
            const employees = await this.employeeRepo.find({
                where: { companyId: dto.companyId, status: 'active' },
                relations: ['user'],
            });
            const countryLower = (dto.recipientCountry || '').toLowerCase();
            for (const emp of employees) {
                const match = (emp.branch || '').toLowerCase().includes(countryLower) ||
                    (emp.address || '').toLowerCase().includes(countryLower);
                if (match) {
                    if (emp.user?.email) emails.push(emp.user.email);
                    if (emp.userId) userIds.push(emp.userId);
                }
            }
        } else if (dto.recipientFilter === 'admin') {
            // Admins of this company: members through their main company or an
            // extra company, holding this company's (or a global) admin-type
            // role, or any role with full rights (manage all).
            const admins = await this.userRepo.createQueryBuilder('user')
                .leftJoin('user.company', 'main')
                .leftJoin('user.companies', 'extra')
                .innerJoin('user.roles', 'role')
                .leftJoin('role.company', 'roleCompany')
                .leftJoin('role.permissions', 'perm')
                .where('(main.id = :companyId OR extra.id = :companyId)', { companyId: dto.companyId })
                .andWhere('(roleCompany.id = :companyId OR roleCompany.id IS NULL)', { companyId: dto.companyId })
                .andWhere('user.isActive = true')
                .andWhere(
                    // The "Admin role" tick counts only on this company's own roles.
                    `(LOWER(TRIM(role.name)) IN (:...roleNames) OR (role.isAdmin = true AND roleCompany.id = :companyId) OR (LOWER(perm.action) = 'manage' AND LOWER(perm.resource) = 'all'))`,
                    { roleNames: ADMIN_ROLE_NAMES },
                )
                .distinct(true)
                .getMany();

            this.logger.log(`Found ${admins.length} admins to notify for company ${dto.companyId}`);
            for (const admin of admins) {
                if (admin.email) emails.push(admin.email);
                userIds.push(admin.id);
            }
        } else if (dto.recipientFilter === 'employees') {
            // "Everyone" only when no list was given at all. An empty list
            // means nobody: a payslip once went to the whole company that way.
            const named = Array.isArray(dto.recipientIds);
            const employees = !named
                ? await this.employeeRepo.find({
                    where: { companyId: dto.companyId, status: 'active' },
                    relations: ['user'],
                })
                : !dto.recipientIds!.length
                ? []
                : await this.employeeRepo.find({
                    where: [
                        { id: In(dto.recipientIds!), companyId: dto.companyId },
                        { userId: In(dto.recipientIds!), companyId: dto.companyId },
                    ],
                    relations: ['user'],
                });
            for (const emp of employees) {
                if (emp.user?.email) emails.push(emp.user.email);
                if (emp.userId) userIds.push(emp.userId);
            }
            // Named login ids with no employee row (an admin who is not on the
            // staff list) still get the in-app notice, if they are in the company.
            if (named && dto.recipientIds!.length) {
                const matched = new Set(employees.flatMap((emp) => [emp.id, emp.userId]));
                const rest = dto.recipientIds!.filter((id) => id && !matched.has(id));
                const users = await this.companyUsers(rest, dto.companyId, options.anyCompany);
                userIds.push(...users.map((u) => u.id));
            }
        } else if (dto.recipientFilter === 'clients') {
            const clientIds = dto.recipientClientIds?.length ? dto.recipientClientIds : dto.recipientIds;
            const clients = clientIds?.length
                ? await this.clientRepo.find({
                    where: { id: In(clientIds), companyId: dto.companyId },
                })
                : await this.clientRepo.find({
                    where: { companyId: dto.companyId },
                });
            for (const client of clients) {
                if (client.email) emails.push(client.email);
            }
        } else if (dto.recipientIds?.length) {
            this.logger.debug(`Resolving recipients by explicit IDs: ${dto.recipientIds.length}`);
            const users = await this.companyUsers(dto.recipientIds, dto.companyId, options.anyCompany);
            userIds.push(...users.map((u) => u.id));
            emails.push(...users.map(u => u.email).filter(Boolean));
        }

        let uniqueEmails = [...new Set(emails)].filter(Boolean);
        let uniqueUserIds = [...new Set(userIds)].filter(id => id && id.trim() !== '');
        const excluded = [...new Set((dto.excludeUserIds || []).filter(Boolean))];
        if (excluded.length) {
            uniqueUserIds = uniqueUserIds.filter((id) => !excluded.includes(id));
            const skip = await this.userRepo.find({ where: { id: In(excluded) }, select: ['id', 'email'] });
            const skipEmails = new Set(skip.map((u) => String(u.email || '').toLowerCase()).filter(Boolean));
            uniqueEmails = uniqueEmails.filter((e) => !skipEmails.has(e.toLowerCase()));
        }
        this.logger.log(`Resolved recipients: ${uniqueUserIds.length} users, ${uniqueEmails.length} emails`);
        return { emails: uniqueEmails, userIds: uniqueUserIds };
    }

    // ─── Send Email ──────────────────────────────────────────────────────────────

    /** The company's own name for the subject line (no more "Difmo Pvt Ltd" on every company's mail). */
    private async companyName(companyId?: string): Promise<string> {
        if (!companyId) return '';
        try {
            const rows = await this.notificationRepo.query('SELECT name FROM company WHERE id = $1 LIMIT 1', [companyId]);
            return String(rows?.[0]?.name || '').trim();
        } catch {
            return '';
        }
    }

    private async sendEmails(
        emails: string[],
        title: string,
        message: string,
        metadata: any = {},
        companyId?: string,
    ): Promise<{ success: number; failure: number }> {
        let success = 0;
        let failure = 0;
        if (!emails.length) return { success, failure };

        // Same body for everyone: build it once.
        const htmlContent = (metadata?.useCustomHtml && metadata?.customHtml)
            ? metadata.customHtml
            : this.getEmailTemplate(metadata.type, title, message, metadata);
        const brand = await this.companyName(companyId);
        const finalSubject = !brand || title.toLowerCase().includes(brand.toLowerCase()) ? title : `${brand} - ${title}`;
        this.logger.log(`[Email] Sending template '${metadata.type}' to ${emails.length} address(es): ${finalSubject}`);

        // A few at a time: a broadcast to hundreds no longer goes one by one.
        for (let start = 0; start < emails.length; start += EMAIL_PARALLEL) {
            const group = emails.slice(start, start + EMAIL_PARALLEL);
            const results = await Promise.allSettled(
                group.map((email) =>
                    this.mailerService.sendMail({
                        to: email,
                        subject: finalSubject,
                        html: htmlContent,
                        attachments: metadata.attachments || [],
                    }),
                ),
            );
            results.forEach((result, index) => {
                if (result.status === 'fulfilled') {
                    success++;
                } else {
                    failure++;
                    this.logger.error(`[Email] Failed to send to ${group[index]}: ${result.reason?.message || result.reason}`);
                }
            });
        }
        return { success, failure };
    }

    // ─── Unified Send Method (Firestore + Email + Socket) ────────────────────────
    /**
     * Sends one notification. From the website (fromHttp) an empty recipient
     * list is an error the sender sees; for internal callers it returns null
     * (logged), so a company with no admin no longer throws inside a listener.
     */
    async send(dto: SendNotificationDto, options: SendOptions = {}): Promise<Notification | null> {
        this.logger.log(`NotificationsService.send called with type: ${dto.type}, recipients count: ${dto.recipientIds?.length || 0}`);
        const { emails, userIds } = await this.resolveRecipients(dto, options);
        this.logger.log(`Resolved: ${emails.length} emails, ${userIds.length} userIds`);

        if (!emails.length && !userIds.length) {
            this.logger.warn(
                `No recipients for "${dto.title}" (filter ${dto.recipientFilter}, company ${dto.companyId || '-'})`,
            );
            if (options.fromHttp) throw new BadRequestException('No recipients found for the selected filter.');
            return null;
        }

        // A password may go in the email body only. It must never be stored
        // in history, copied to Firestore, sent in a push or a socket event.
        const { password: _secret, ...safeMeta } = (dto.metadata || {}) as any;
        const emailMeta = dto.metadata;
        // Live copies (Firestore, socket, push) never carry the email HTML or
        // salary figures: the push payload is small and visible on the device.
        const liveMeta = Object.fromEntries(
            Object.entries(safeMeta).filter(([key]) => !PRIVATE_META_KEYS.has(key.toLowerCase())),
        );

        // 1. Save to SQL Database (History)
        const notification = this.notificationRepo.create({
            title: dto.title,
            message: dto.message,
            type: dto.type,
            recipientFilter: dto.recipientFilter,
            recipientIds: userIds,
            recipientEmails: emails,
            metadata: safeMeta,
            companyId: dto.companyId,
            sentById: dto.sentById,
            status: 'sent',
        });
        await this.notificationRepo.save(notification);
        await this.saveRecipients(notification, userIds);

        // 2. Real-time Firestore Sync (Powers the dynamic 
        await this.sendToFirestore(userIds, dto.title, dto.message, liveMeta);

        // 3. Instant Socket.io Toast
        userIds.forEach(id => {
            // Metadata first, so a metadata.title can never replace the real title.
            // The row itself goes along so the bell can add it without a re-fetch.
            this.gateway.sendNotificationToUser(id, {
                ...liveMeta,
                title: dto.title,
                message: dto.message,
                notificationId: notification.id,
                createdAt: notification.createdAt,
                item: {
                    id: notification.id,
                    title: dto.title,
                    message: dto.message,
                    type: dto.type,
                    createdAt: notification.createdAt,
                    metadata: this.publicMeta(liveMeta),
                    read: false,
                    readAt: null,
                },
            });
        });

        // 4. Send FCM Push Notification immediately (never block on SMTP email)
        if (dto.type === 'push' || dto.type === 'both' || dto.type === 'realtime') {
            await this.sendPushNotifications(userIds, dto.title, dto.message, { ...liveMeta, notificationId: notification.id });
        }

        // 5. Nodemailer Email Alerts
        if (dto.type === 'email' || dto.type === 'both') {
            this.logger.log(`Attempting to send emails to: ${emails.join(', ')}`);
            try {
                const results = await this.sendEmails(
                    emails,
                    dto.title,
                    dto.message,
                    { ...emailMeta, attachments: dto.attachments },
                    dto.companyId,
                );
                notification.successCount = results.success;
                notification.failureCount = results.failure;
                notification.status = results.failure > 0 && results.success === 0 ? 'failed' : 'sent';
                await this.notificationRepo.save(notification);
                this.logger.log(`Email send results: Success=${results.success}, Failure=${results.failure}`);
            } catch (err) {
                notification.status = 'failed';
                await this.notificationRepo.save(notification);
                this.logger.error(`Email send failed (push already sent): ${err?.message || err}`);
            }
        }

        return notification;
    }

    // ─── History ──────────────────────────────────────────────────────────────────

    async getHistory(companyId: string): Promise<Notification[]> {
        return this.notificationRepo.find({
            where: { companyId },
            order: { createdAt: 'DESC' },
            take: 100,
        });
    }

    // ─── Per-person list, read and cleared state (notification_recipient) ────────
    // Table from src/migrations/2026-12-31-notification-recipients.sql. Until
    // that migration runs, the list falls back to the old recipientIds scan
    // (scoped by company) and read/clear only touch Firestore.

    private missingTable(err: any): boolean {
        return err?.code === '42P01' || /notification_recipient/.test(String(err?.message || ''));
    }

    private async saveRecipients(notification: Notification, userIds: string[]) {
        if (!userIds.length) return;
        try {
            await this.notificationRepo.query(
                `INSERT INTO notification_recipient ("notificationId", "userId", "companyId", "createdAt")
                 SELECT $1, u, $3, $4 FROM unnest($2::varchar[]) AS u
                 ON CONFLICT DO NOTHING`,
                [notification.id, userIds, notification.companyId || null, notification.createdAt || new Date()],
            );
        } catch (err) {
            if (this.missingTable(err)) {
                this.logger.warn('notification_recipient table missing: run the 2026-12-31 migration.');
            } else {
                this.logger.error(`Saving notification recipients failed: ${err?.message}`);
            }
        }
    }

    /** Metadata the recipient may see: no HTML bodies, salary figures, passwords or recipient lists. */
    private publicMeta(raw: any): Record<string, any> {
        let meta: any = raw;
        if (typeof meta === 'string') {
            try {
                meta = JSON.parse(meta);
            } catch {
                meta = {};
            }
        }
        if (!meta || typeof meta !== 'object') return {};
        const out: Record<string, any> = {};
        for (const [key, value] of Object.entries(meta)) {
            if (PRIVATE_META_KEYS.has(key.toLowerCase())) continue;
            if (value === undefined) continue;
            if (typeof value === 'string' && value.length > 500) continue;
            if (Array.isArray(value)) {
                if (value.every((v) => v === null || typeof v !== 'object')) out[key] = value;
                continue;
            }
            if (value && typeof value === 'object') continue;
            out[key] = value;
        }
        return out;
    }

    private toMine(row: any): MyNotification {
        const readAt = row.readAt ?? row.readat ?? null;
        return {
            id: row.id,
            title: row.title,
            message: row.message,
            type: row.type,
            createdAt: row.createdAt ?? row.createdat,
            metadata: this.publicMeta(row.metadata),
            read: !!readAt,
            readAt: readAt ? new Date(readAt) : null,
        };
    }

    async getUserNotifications(userId: string, companyId?: string | null): Promise<MyNotification[]> {
        try {
            const rows = await this.notificationRepo.query(
                `SELECT n.id, n.title, n.message, n.type, n."createdAt", n.metadata, r."readAt"
                   FROM notification_recipient r
                   JOIN notification n ON n.id = r."notificationId"
                  WHERE r."userId" = $1
                    AND r."clearedAt" IS NULL
                    AND ($2::varchar IS NULL OR r."companyId" = $2)
                  ORDER BY r."createdAt" DESC
                  LIMIT 30`,
                [userId, companyId || null],
            );
            return rows.map((row: any) => this.toMine(row));
        } catch (err) {
            if (!this.missingTable(err)) throw err;
            this.logger.warn('notification_recipient table missing: using the old recipient scan.');
        }
        const qb = this.notificationRepo
            .createQueryBuilder('n')
            .select(['n.id', 'n.title', 'n.message', 'n.type', 'n.createdAt', 'n.metadata'])
            .where('n.recipientIds LIKE :userId', { userId: `%${userId}%` });
        if (companyId) qb.andWhere('n.companyId = :companyId', { companyId });
        const rows = await qb.orderBy('n.createdAt', 'DESC').limit(30).getMany();
        return rows.map((row) => this.toMine({ ...row, readAt: null }));
    }

    private affected(result: any): number {
        if (Array.isArray(result) && typeof result[1] === 'number') return result[1];
        if (Array.isArray(result)) return result.length;
        return Number(result?.affected || result?.rowCount || 0);
    }

    async getStats(companyId: string) {
        const notifications = await this.notificationRepo.find({
            where: { companyId },
            order: { createdAt: 'DESC' },
            take: 200,
        });

        return {
            total: notifications.length,
            sent: notifications.filter((item) => item.status === 'sent').length,
            failed: notifications.filter((item) => item.status === 'failed').length,
            emailOnly: notifications.filter((item) => item.type === 'email').length,
            multiChannel: notifications.filter((item) => item.type === 'both').length,
        };
    }

    async getAllEmployees(companyId: string) {
        return this.employeeRepo.find({
            where: { companyId, status: 'active' },
            relations: ['user'],
        });
    }

    // ─── Interaction Logic ──────────────────────────────────────────────────────

    /** Marks the caller's notifications read: all of them, or only the given ids. */
    async markAllAsRead(userId: string, ids?: string[]) {
        const only = (ids || []).map((id) => String(id || '').trim()).filter(Boolean);
        let count = 0;
        try {
            const result = await this.notificationRepo.query(
                `UPDATE notification_recipient SET "readAt" = now()
                  WHERE "userId" = $1 AND "readAt" IS NULL
                    AND (cardinality($2::uuid[]) = 0 OR "notificationId" = ANY($2::uuid[]))`,
                [userId, only],
            );
            count = this.affected(result);
        } catch (err) {
            if (!this.missingTable(err)) throw err;
            this.logger.warn('notification_recipient table missing: read state only in Firestore.');
        }

        if (this.firestoreOn && !only.length) {
            try {
                const snapshot = await this.firestore.collection('notifications')
                    .where('userId', '==', userId)
                    .where('read', '==', false)
                    .get();
                await this.firestoreChunks(snapshot.docs, (batch, doc) => batch.update(doc.ref, { read: true }));
            } catch (err) {
                this.logger.warn(`Firestore mark-read failed: ${err?.message}`);
            }
        }
        this.logger.log(`Marked ${count} notifications as read for user ${userId}`);
        return { count };
    }

    /** Hides the caller's notifications from their list. History for admins is kept. */
    async clearAll(userId: string) {
        let count = 0;
        try {
            const result = await this.notificationRepo.query(
                `UPDATE notification_recipient
                    SET "clearedAt" = now(), "readAt" = COALESCE("readAt", now())
                  WHERE "userId" = $1 AND "clearedAt" IS NULL`,
                [userId],
            );
            count = this.affected(result);
        } catch (err) {
            if (!this.missingTable(err)) throw err;
            this.logger.warn('notification_recipient table missing: clear only in Firestore.');
        }

        if (this.firestoreOn) {
            try {
                const snapshot = await this.firestore.collection('notifications')
                    .where('userId', '==', userId)
                    .get();
                await this.firestoreChunks(snapshot.docs, (batch, doc) => batch.delete(doc.ref));
            } catch (err) {
                this.logger.warn(`Firestore clear failed: ${err?.message}`);
            }
        }
        this.logger.log(`Cleared ${count} notifications for user ${userId}`);
        return { count };
    }
}
