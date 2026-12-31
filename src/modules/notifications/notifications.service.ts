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
}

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
        this.logger.log('NotificationsService initialized');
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
        if (!this.firestore) {
            this.logger.warn('Firestore not initialized, skipping real-time sync.');
            return;
        }

        const batch = this.firestore.batch();
        const timestamp = admin.firestore.FieldValue.serverTimestamp();

        // Sanitize metadata to remove any undefined properties and strip custom prototypes (TypeORM entities)
        let cleanMetadata = {};
        try {
            cleanMetadata = metadata ? JSON.parse(JSON.stringify(metadata)) : {};
        } catch (e) {
            this.logger.warn(`Failed to parse metadata for Firestore: ${e.message}`);
        }

        userIds.forEach(userId => {
            if (!userId) return;
            try {
                const docRef = this.firestore.collection('notifications').doc();
                batch.set(docRef, {
                    userId,
                    title,
                    message,
                    read: false,
                    timestamp,
                    type: cleanMetadata['type'] || 'system',
                    priority: cleanMetadata['priority'] || 'medium',
                    ...cleanMetadata
                });
            } catch (e) {
                this.logger.error(`[FirestoreSync] Failed to set batch doc for ${userId}: ${e.message}`);
            }
        });

        try {
            await batch.commit();
            this.logger.log(`[FirestoreSync] Successfully committed batch for ${userIds.length} users. Collection: 'notifications'`);
            this.logger.debug(`[FirestoreSync] Targeted User IDs: ${userIds.join(', ')}`);
        } catch (error) {
            this.logger.error(`[FirestoreSync] CRITICAL: Failed to commit Firestore batch: ${error.message}`);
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

        const cleanMetadata: any = {};
        if (metadata) {
            Object.keys(metadata).forEach(key => {
                if (key === 'project') return; // Skip heavy objects to prevent FCM payload limit (4KB) or circular JSON errors
                
                if (metadata[key] !== undefined && metadata[key] !== null) {
                    try {
                        cleanMetadata[key] = typeof metadata[key] === 'object' 
                            ? JSON.stringify(metadata[key]) 
                            : String(metadata[key]);
                    } catch (e) {
                        this.logger.warn(`Failed to stringify metadata key ${key} for FCM: ${e.message}`);
                    }
                }
            });
        }

        const tone = this.alertTone(metadata);
        cleanMetadata.kind = 'arrival';
        cleanMetadata.overlay = '1';
        cleanMetadata.tone = tone;
        cleanMetadata.title = title;
        cleanMetadata.body = message;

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
        if (other.length) {
            await this.multicast({
                tokens: other,
                data: cleanMetadata,
                notification: { title, body: message },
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
        if (!this.firestore) return;
        await this.firestore
            .collection('notifications')
            .doc(`task-alarm-${userId}`)
            .delete()
            .catch((err) => this.logger.warn(`Alarm inbox clear failed: ${err?.message}`));
    }

    private async upsertAlarmInbox(userId: string, title: string, message: string, taskId: string) {
        if (!this.firestore) return;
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
        const rows = await this.fcmTokenRepo.find({ where: { userId } });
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
        const appUrl = 'https://dashflow-frontend.vercel.app';
        const content = getSpecializedContent(type, title, message, metadata, appUrl);
        return getEmailLayout(title, content);
    }


    private async resolveRecipients(dto: SendNotificationDto): Promise<{ emails: string[]; userIds: string[] }> {
        const emails: string[] = [...(dto.recipientEmails || [])];
        const userIds: string[] = [...(dto.recipientIds || [])];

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
            const admins = await this.userRepo.createQueryBuilder('user')
                .leftJoinAndSelect('user.roles', 'role')
                .where('user.companyId = :companyId', { companyId: dto.companyId })
                .andWhere('LOWER(role.name) IN (:...roleNames)', { roleNames: ['admin', 'super admin', 'superadmin', 'administrator'] })
                .getMany();

            this.logger.log(`Found ${admins.length} admins to notify for company ${dto.companyId}`);
            for (const admin of admins) {
                if (admin.email) emails.push(admin.email);
                userIds.push(admin.id);
            }
        } else if (dto.recipientFilter === 'employees') {
            const employees = dto.recipientIds?.length
                ? await this.employeeRepo.find({
                    where: [
                        { id: In(dto.recipientIds), companyId: dto.companyId },
                        { userId: In(dto.recipientIds), companyId: dto.companyId },
                    ],
                    relations: ['user'],
                })
                : await this.employeeRepo.find({
                    where: { companyId: dto.companyId, status: 'active' },
                    relations: ['user'],
                });
            for (const emp of employees) {
                if (emp.user?.email) emails.push(emp.user.email);
                if (emp.userId) userIds.push(emp.userId);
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
            this.logger.debug(`Resolving recipients by explicit IDs: ${dto.recipientIds.join(', ')}`);
            userIds.push(...dto.recipientIds);
            const users = await this.userRepo.find({ where: { id: In(dto.recipientIds) } });
            emails.push(...users.map(u => u.email).filter(Boolean));
        }

        const uniqueEmails = [...new Set(emails)].filter(Boolean);
        const uniqueUserIds = [...new Set(userIds)].filter(id => id && id.trim() !== '');
        this.logger.log(`Resolved recipients: ${uniqueUserIds.length} users, ${uniqueEmails.length} emails`);
        return { emails: uniqueEmails, userIds: uniqueUserIds };
    }

    // ─── Send Email ──────────────────────────────────────────────────────────────

    private async sendEmails(emails: string[], title: string, message: string, metadata: any = {}): Promise<{ success: number; failure: number }> {
        let success = 0;
        let failure = 0;

        for (const email of emails) {
            try {
                const htmlContent = (metadata?.useCustomHtml && metadata?.customHtml)
                    ? metadata.customHtml
                    : this.getEmailTemplate(metadata.type, title, message, metadata);
                const finalSubject = title.includes('Difmo') ? title : `Difmo Pvt Ltd - ${title}`;
                this.logger.log(`[Email] Sending template '${metadata.type}' to ${email} with subject: ${finalSubject}`);
                await this.mailerService.sendMail({
                    to: email,
                    subject: finalSubject,
                    html: htmlContent,
                    attachments: metadata.attachments || [],
                });
                success++;
            } catch (err) {
                this.logger.error(`[Email] Failed to send to ${email}: ${err?.message || err}`);
                this.logger.debug(err);
                failure++;
            }
        }
        return { success, failure };
    }

    // ─── Unified Send Method (Firestore + Email + Socket) ────────────────────────
    async send(dto: SendNotificationDto): Promise<Notification> {
        this.logger.log(`NotificationsService.send called with type: ${dto.type}, recipients count: ${dto.recipientIds?.length || 0}`);
        const { emails, userIds } = await this.resolveRecipients(dto);
        this.logger.log(`Resolved: ${emails.length} emails, ${userIds.length} userIds`);

        if (!emails.length && !userIds.length) {
            this.logger.warn(`No recipients found for filter: ${dto.recipientFilter}`);
            throw new BadRequestException('No recipients found for the selected filter.');
        }

        // 1. Save to SQL Database (History)
        const notification = this.notificationRepo.create({
            title: dto.title,
            message: dto.message,
            type: dto.type,
            recipientFilter: dto.recipientFilter,
            recipientIds: userIds,
            recipientEmails: emails,
            metadata: dto.metadata,
            companyId: dto.companyId,
            sentById: dto.sentById,
            status: 'sent',
        });
        await this.notificationRepo.save(notification);

        // 2. Real-time Firestore Sync (Powers the dynamic 
        await this.sendToFirestore(userIds, dto.title, dto.message, dto.metadata);

        // 3. Instant Socket.io Toast
        userIds.forEach(id => {
            this.gateway.sendNotificationToUser(id, {
                title: dto.title,
                message: dto.message,
                ...dto.metadata
            });
        });

        // 4. Send FCM Push Notification immediately (never block on SMTP email)
        if (dto.type === 'push' || dto.type === 'both' || dto.type === 'realtime') {
            await this.sendPushNotifications(userIds, dto.title, dto.message, dto.metadata);
        }

        // 5. Nodemailer Email Alerts
        if (dto.type === 'email' || dto.type === 'both') {
            this.logger.log(`Attempting to send emails to: ${emails.join(', ')}`);
            try {
                const results = await this.sendEmails(emails, dto.title, dto.message, { ...dto.metadata, attachments: dto.attachments });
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

    // ─── Direct User Notifications (SQL Fallback) ─────────────────────────────────
    async getUserNotifications(userId: string): Promise<Notification[]> {

        return this.notificationRepo
            .createQueryBuilder('n')
            .where('n.recipientIds LIKE :userId', { userId: `%${userId}%` })
            .orderBy('n.createdAt', 'DESC')
            .limit(30)
            .getMany();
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

    async markAllAsRead(userId: string) {

        if (!this.firestore) return;

        const snapshot = await this.firestore.collection('notifications')
            .where('userId', '==', userId)
            .where('read', '==', false)
            .get();

        if (snapshot.empty) return { count: 0 };

        const batch = this.firestore.batch();
        snapshot.docs.forEach(doc => {
            batch.update(doc.ref, { read: true });
        });

        await batch.commit();
        this.logger.log(`Marked ${snapshot.size} notifications as read for user ${userId}`);
        return { count: snapshot.size };
    }

    async clearAll(userId: string) {
        // 1. Clear from Firestore (Batch delete)
        if (!this.firestore) return;

        const snapshot = await this.firestore.collection('notifications')
            .where('userId', '==', userId)
            .get();

        if (snapshot.empty) return { count: 0 };

        const batch = this.firestore.batch();
        snapshot.docs.forEach(doc => {
            batch.delete(doc.ref);
        });

        await batch.commit();
        this.logger.log(`Cleared ${snapshot.size} notifications for user ${userId}`);
        return { count: snapshot.size };
    }
}
