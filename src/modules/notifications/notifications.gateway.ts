import {
    WebSocketGateway,
    WebSocketServer,
    SubscribeMessage,
    OnGatewayConnection,
    OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';

@WebSocketGateway({
    cors: {
        origin: '*',
    },
})
export class NotificationsGateway implements OnGatewayConnection, OnGatewayDisconnect {
    @WebSocketServer()
    server: Server;

    private logger: Logger = new Logger('NotificationsGateway');

    handleConnection(client: Socket) {
        this.logger.log(`Client connected: ${client.id}`);
    }

    handleDisconnect(client: Socket) {
        this.logger.log(`Client disconnected: ${client.id}`);
    }
    @SubscribeMessage('join')
    handleJoinRoom(client: Socket, userId: string) {
        client.join(`user_${userId}`);
        this.logger.log(`Client ${client.id} joined room user_${userId}`);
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
    handleJoinChannel(client: Socket, channelId: string) {
        if (channelId) client.join(`channel_${channelId}`);
        return { status: 'ok' };
    }

    @SubscribeMessage('leave_channel')
    handleLeaveChannel(client: Socket, channelId: string) {
        if (channelId) client.leave(`channel_${channelId}`);
        return { status: 'ok' };
    }

    @SubscribeMessage('team_chat_typing')
    handleTyping(client: Socket, payload: { channelId: string; userName: string; userId: string }) {
        if (payload?.channelId) {
            client.to(`channel_${payload.channelId}`).emit('team_chat:typing', payload);
        }
    }

    sendToChannel(channelId: string, event: string, data: any) {
        this.server?.to(`channel_${channelId}`).emit(event, data);
    }

    broadcastNotification(data: any) {
        this.server.emit('notification', data);
    }
}
