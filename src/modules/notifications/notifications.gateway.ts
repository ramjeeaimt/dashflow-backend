import {
    WebSocketGateway,
    WebSocketServer,
    SubscribeMessage,
    OnGatewayInit,
    OnGatewayConnection,
    OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';

type Authenticator = (token: string) => Promise<any | null>;
type ChannelRule = (channelId: string, user: any) => Promise<boolean>;

const nameOf = (user: any) =>
    `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || 'Teammate';

/**
 * Live updates. A client must connect with its login token
 * (`io(url, { auth: { token } })`). It is placed in its own user room by the
 * server, and may only enter chat channels it is allowed to read.
 */
@WebSocketGateway({
    cors: {
        origin: '*',
    },
})
export class NotificationsGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
    @WebSocketServer()
    server: Server;

    private logger: Logger = new Logger('NotificationsGateway');
    // Supplied by the auth and chat modules, which this module cannot import.
    private authenticate: Authenticator = async () => null;
    private canReadChannel: ChannelRule = async () => false;

    useAuthenticator(fn: Authenticator) {
        this.authenticate = fn;
    }

    useChannelRule(fn: ChannelRule) {
        this.canReadChannel = fn;
    }

    afterInit(server: Server) {
        server.use(async (client, next) => {
            try {
                const token = this.tokenOf(client);
                const user = token ? await this.authenticate(token) : null;
                if (!user) return next(new Error('unauthorized'));
                client.data.token = token;
                client.data.user = user;
                next();
            } catch {
                next(new Error('unavailable'));
            }
        });
    }

    handleConnection(client: Socket) {
        client.join(`user_${client.data.user.id}`);
        // Cut the connection when the login token runs out; the website then
        // reconnects with its new token.
        const left = this.msUntilExpiry(client.data.token);
        if (left !== null) {
            client.data.expiryTimer = setTimeout(() => client.disconnect(true), Math.max(left, 0));
        }
        this.logger.log(`Client connected: ${client.id}`);
    }

    handleDisconnect(client: Socket) {
        if (client.data?.expiryTimer) clearTimeout(client.data.expiryTimer);
        this.logger.log(`Client disconnected: ${client.id}`);
    }

    /** Milliseconds until the JWT `exp` (already verified at connect), or null when it has none. */
    private msUntilExpiry(token: string): number | null {
        try {
            const part = String(token || '').split('.')[1];
            if (!part) return null;
            const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
            const exp = Number(payload?.exp);
            if (!Number.isFinite(exp) || exp <= 0) return null;
            // setTimeout tops out near 24.8 days.
            return Math.min(exp * 1000 - Date.now(), 2_000_000_000);
        } catch {
            return null;
        }
    }

    /** Kept for older clients. The room always comes from the login, never the message. */
    @SubscribeMessage('join')
    handleJoinRoom(client: Socket) {
        client.join(`user_${client.data.user.id}`);
        return { status: 'ok' };
    }

    sendNotificationToUser(userId: string, data: any) {
        this.server?.to(`user_${userId}`).emit('notification', data);
    }
    /** Any named event to one user's devices (e.g. `chat_message`). */
    sendToUser(userId: string, event: string, data: any) {
        this.server?.to(`user_${userId}`).emit(event, data);
    }

    @SubscribeMessage('join_channel')
    async handleJoinChannel(client: Socket, channelId: string) {
        const allowed = await this.canReadChannel(channelId, client.data.user).catch(() => false);
        if (!allowed) return { status: 'forbidden' };
        client.join(`channel_${channelId}`);
        return { status: 'ok' };
    }

    @SubscribeMessage('leave_channel')
    handleLeaveChannel(client: Socket, channelId: string) {
        if (channelId) client.leave(`channel_${channelId}`);
        return { status: 'ok' };
    }

    @SubscribeMessage('team_chat_typing')
    handleTyping(client: Socket, payload: { channelId: string }) {
        const room = `channel_${payload?.channelId}`;
        if (!client.rooms.has(room)) return;
        client.to(room).emit('team_chat:typing', {
            channelId: payload.channelId,
            userId: client.data.user.id,
            userName: nameOf(client.data.user),
        });
    }

    sendToChannel(channelId: string, event: string, data: any) {
        this.server?.to(`channel_${channelId}`).emit(event, data);
    }

    broadcastNotification(data: any) {
        this.server?.emit('notification', data);
    }

    /**
     * Someone's access changed (left, new password, new role): drop connections
     * whose login no longer works and channels they may no longer read.
     * Pass null to check everybody.
     */
    async recheck(userId: string | null): Promise<void> {
        const clients = [...(this.server?.sockets?.sockets?.values() || [])].filter(
            (c) => !userId || c.data.user?.id === userId,
        );
        for (const client of clients) {
            try {
                const user = await this.authenticate(client.data.token);
                if (!user) {
                    client.disconnect(true);
                    continue;
                }
                client.data.user = user;
                for (const room of [...client.rooms]) {
                    if (!room.startsWith('channel_')) continue;
                    if (!(await this.canReadChannel(room.slice('channel_'.length), user))) client.leave(room);
                }
            } catch (err) {
                this.logger.warn(`Could not re-check a live connection: ${err?.message}`);
            }
        }
    }

    private tokenOf(client: Socket): string {
        const fromAuth = client.handshake.auth?.token;
        const header = String(client.handshake.headers?.authorization || '');
        const raw = typeof fromAuth === 'string' && fromAuth ? fromAuth : header;
        return raw.replace(/^Bearer\s+/i, '').trim();
    }
}
