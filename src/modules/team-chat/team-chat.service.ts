import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import {
  ChatAttachment,
  ChatChannel,
  ChatChannelMember,
  ChatMessage,
} from './team-chat.entities';
import { Employee } from '../employees/employee.entity';
import { NotificationsGateway } from '../notifications/notifications.gateway';

@Injectable()
export class TeamChatService {
  constructor(
    @InjectRepository(ChatChannel)
    private readonly channelRepo: Repository<ChatChannel>,
    @InjectRepository(ChatChannelMember)
    private readonly memberRepo: Repository<ChatChannelMember>,
    @InjectRepository(ChatMessage)
    private readonly messageRepo: Repository<ChatMessage>,
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    private readonly gateway: NotificationsGateway,
  ) {}

  private displayName(user: any): string {
    const full = `${user?.firstName || ''} ${user?.lastName || ''}`.trim();
    return full || user?.name || user?.email || 'Teammate';
  }

  private async ensureDefaultChannels(companyId: string, userId: string) {
    const count = await this.channelRepo.count({ where: { companyId, type: 'public' } });
    if (count > 0) return;

    const defaults = [
      { name: 'general', description: 'Company-wide announcements and team chat' },
      { name: 'random', description: 'Casual conversations, ideas, and watercooler chat' },
    ];
    for (const def of defaults) {
      const ch = await this.channelRepo.save(
        this.channelRepo.create({
          companyId,
          name: def.name,
          description: def.description,
          type: 'public',
          createdByUserId: userId,
        }),
      );
      await this.memberRepo.save(
        this.memberRepo.create({
          channelId: ch.id,
          userId,
          role: 'owner',
          lastReadAt: new Date(),
        }),
      );
    }
  }

  async getBootstrap(companyId: string, user: any) {
    const userId = user.id;
    await this.ensureDefaultChannels(companyId, userId);

    const [allChannels, myMemberships, employees] = await Promise.all([
      this.channelRepo.find({ where: { companyId }, order: { createdAt: 'ASC' } }),
      this.memberRepo.find({ where: { userId } }),
      this.employeeRepo.find({
        where: { companyId },
        relations: ['user', 'designation'],
      }),
    ]);

    const memberChannelIds = new Set(myMemberships.map((m) => m.channelId));
    const membershipByChannel = new Map(myMemberships.map((m) => [m.channelId, m]));

    const userMap = new Map<string, { id: string; name: string; email: string | null; avatar: string | null; designation: string | null }>();
    for (const e of employees) {
      if (!e.user?.id) continue;
      userMap.set(e.user.id, {
        id: e.user.id,
        name: this.displayName(e.user),
        email: e.user.email || null,
        avatar: (e.user as any)?.avatar || (e.user as any)?.profileImage || null,
        designation: e.designation?.name || null,
      });
    }
    if (!userMap.has(userId)) {
      userMap.set(userId, {
        id: userId,
        name: this.displayName(user),
        email: user?.email || null,
        avatar: user?.avatar || null,
        designation: null,
      });
    }

    const visibleChannels = allChannels.filter(
      (c) => c.type === 'public' || memberChannelIds.has(c.id),
    );

    const dmChannelIds = visibleChannels.filter((c) => c.type === 'dm').map((c) => c.id);
    const dmMembers = dmChannelIds.length
      ? await this.memberRepo.find({ where: { channelId: In(dmChannelIds) } })
      : [];

    const channels: any[] = [];
    const dms: any[] = [];

    for (const ch of visibleChannels) {
      const membership = membershipByChannel.get(ch.id);
      const lastReadAt = membership?.lastReadAt || new Date(0);
      const unreadCount = await this.messageRepo
        .createQueryBuilder('m')
        .where('m.channelId = :cid', { cid: ch.id })
        .andWhere('m.parentId IS NULL')
        .andWhere('m.isDeleted = false')
        .andWhere('m.createdAt > :lastRead', { lastRead: lastReadAt })
        .andWhere('m.senderUserId != :uid', { uid: userId })
        .getCount();

      if (ch.type === 'dm') {
        const peerMember = dmMembers.find((m) => m.channelId === ch.id && m.userId !== userId)
          || dmMembers.find((m) => m.channelId === ch.id);
        const peer = peerMember ? userMap.get(peerMember.userId) : null;
        dms.push({
          id: ch.id,
          type: 'dm',
          name: peer?.name || ch.name,
          peerUserId: peer?.id || null,
          peerAvatar: peer?.avatar || null,
          peerDesignation: peer?.designation || null,
          unreadCount,
        });
      } else {
        channels.push({
          id: ch.id,
          name: ch.name,
          description: ch.description,
          type: ch.type,
          isMember: memberChannelIds.has(ch.id),
          unreadCount,
          createdAt: ch.createdAt.toISOString(),
        });
      }
    }

    return {
      channels,
      dms,
      members: Array.from(userMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async createChannel(
    companyId: string,
    user: any,
    body: { name?: string; description?: string; type?: 'public' | 'private'; memberIds?: string[] },
  ) {
    const cleanName = String(body?.name || '')
      .trim()
      .toLowerCase()
      .replace(/^#/, '')
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!cleanName) throw new BadRequestException('Channel name is required.');

    const type = body?.type === 'private' ? 'private' : 'public';
    const ch = await this.channelRepo.save(
      this.channelRepo.create({
        companyId,
        name: cleanName,
        description: body?.description ? String(body.description).trim() : null,
        type,
        createdByUserId: user.id,
      }),
    );

    const uniqueMembers = new Set<string>([user.id, ...(Array.isArray(body?.memberIds) ? body.memberIds : [])]);
    await this.memberRepo.save(
      Array.from(uniqueMembers).map((uid) =>
        this.memberRepo.create({
          channelId: ch.id,
          userId: uid,
          role: uid === user.id ? 'owner' : 'member',
          lastReadAt: new Date(),
        }),
      ),
    );

    for (const uid of uniqueMembers) {
      this.gateway.sendToUser(uid, 'team_chat:channel', { action: 'created', channelId: ch.id });
    }
    return ch;
  }

  async openDm(companyId: string, user: any, targetUserId: string) {
    if (!targetUserId) throw new BadRequestException('targetUserId is required.');
    const sorted = [user.id, targetUserId].sort();
    const dmKey = `${sorted[0]}:${sorted[1]}`;

    let existing = await this.channelRepo.findOne({ where: { companyId, type: 'dm', dmKey } });
    if (existing) return existing;

    const ch = await this.channelRepo.save(
      this.channelRepo.create({
        companyId,
        name: 'Direct Message',
        type: 'dm',
        dmKey,
        createdByUserId: user.id,
      }),
    );
    const ids = Array.from(new Set([user.id, targetUserId]));
    await this.memberRepo.save(
      ids.map((uid) =>
        this.memberRepo.create({
          channelId: ch.id,
          userId: uid,
          role: 'member',
          lastReadAt: new Date(),
        }),
      ),
    );
    for (const uid of ids) {
      this.gateway.sendToUser(uid, 'team_chat:channel', { action: 'created', channelId: ch.id });
    }
    return ch;
  }

  private async assertAccess(companyId: string, channelId: string, userId: string) {
    const ch = await this.channelRepo.findOne({ where: { id: channelId, companyId } });
    if (!ch) throw new NotFoundException('Channel not found.');
    const member = await this.memberRepo.findOne({ where: { channelId, userId } });
    if (ch.type !== 'public' && !member) {
      throw new ForbiddenException('You are not a member of this channel.');
    }
    return { ch, member };
  }

  async addMembers(companyId: string, channelId: string, userId: string, userIds: string[]) {
    const { ch } = await this.assertAccess(companyId, channelId, userId);
    const existing = await this.memberRepo.find({ where: { channelId } });
    const existingSet = new Set(existing.map((m) => m.userId));
    const toAdd = (userIds || []).filter((uid) => uid && !existingSet.has(uid));
    if (toAdd.length > 0) {
      await this.memberRepo.save(
        toAdd.map((uid) =>
          this.memberRepo.create({
            channelId,
            userId: uid,
            role: 'member',
            lastReadAt: new Date(),
          }),
        ),
      );
      for (const uid of toAdd) {
        this.gateway.sendToUser(uid, 'team_chat:channel', { action: 'added', channelId: ch.id });
      }
    }
    return { ok: true, added: toAdd.length };
  }

  async getMessages(
    companyId: string,
    channelId: string,
    userId: string,
    opts?: { parentId?: string; search?: string },
  ) {
    const { member } = await this.assertAccess(companyId, channelId, userId);

    // Ensure public channel visitor becomes member so unread tracking works
    if (!member) {
      await this.memberRepo.save(
        this.memberRepo.create({ channelId, userId, role: 'member', lastReadAt: new Date() }),
      );
    } else {
      await this.memberRepo.update({ id: member.id }, { lastReadAt: new Date() });
    }

    const qb = this.messageRepo
      .createQueryBuilder('m')
      .where('m.channelId = :channelId', { channelId })
      .andWhere('m.isDeleted = false');

    if (opts?.parentId) {
      qb.andWhere('m.parentId = :parentId', { parentId: opts.parentId });
    } else {
      qb.andWhere('m.parentId IS NULL');
    }

    if (opts?.search?.trim()) {
      qb.andWhere('LOWER(m.content) LIKE :q', { q: `%${opts.search.trim().toLowerCase()}%` });
    }

    const messages = await qb.orderBy('m.createdAt', 'ASC').take(200).getMany();

    // Thread reply counts for top-level messages
    let replyCounts = new Map<string, number>();
    if (!opts?.parentId && messages.length > 0) {
      const parentIds = messages.map((m) => m.id);
      const counts = await this.messageRepo
        .createQueryBuilder('r')
        .select('r.parentId', 'parentId')
        .addSelect('COUNT(*)', 'cnt')
        .where('r.parentId IN (:...ids)', { ids: parentIds })
        .andWhere('r.isDeleted = false')
        .groupBy('r.parentId')
        .getRawMany();
      replyCounts = new Map(counts.map((c) => [c.parentId, Number(c.cnt) || 0]));
    }

    return messages.map((m) => ({
      ...m,
      replyCount: replyCounts.get(m.id) || 0,
      createdAt: m.createdAt.toISOString(),
      updatedAt: m.updatedAt.toISOString(),
    }));
  }

  async sendMessage(
    companyId: string,
    channelId: string,
    user: any,
    body: { content?: string; parentId?: string | null; attachments?: ChatAttachment[] },
  ) {
    const { ch, member } = await this.assertAccess(companyId, channelId, user.id);
    if (!member) {
      await this.memberRepo.save(
        this.memberRepo.create({ channelId, userId: user.id, role: 'member', lastReadAt: new Date() }),
      );
    }

    const content = String(body?.content || '').trim();
    const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
    if (!content && attachments.length === 0) {
      throw new BadRequestException('Message content or attachment is required.');
    }

    const saved = await this.messageRepo.save(
      this.messageRepo.create({
        channelId,
        companyId,
        senderUserId: user.id,
        senderName: this.displayName(user),
        senderAvatar: user?.avatar || user?.profileImage || null,
        parentId: body?.parentId || null,
        content,
        attachments: attachments.length ? attachments : null,
        reactions: {},
      }),
    );

    const payload = {
      ...saved,
      replyCount: 0,
      createdAt: saved.createdAt.toISOString(),
      updatedAt: saved.updatedAt.toISOString(),
    };

    this.gateway.sendToChannel(channelId, 'team_chat:message', payload);

    // Notify channel members (for unread badges / DMs)
    const members = await this.memberRepo.find({ where: { channelId } });
    for (const m of members) {
      if (m.userId !== user.id) {
        this.gateway.sendToUser(m.userId, 'team_chat:unread', {
          channelId,
          channelName: ch.name,
          senderName: saved.senderName,
          preview: content.slice(0, 80) || 'Sent an attachment',
        });
      }
    }

    return payload;
  }

  async updateMessage(
    companyId: string,
    messageId: string,
    user: any,
    body: { content?: string; isPinned?: boolean },
  ) {
    const msg = await this.messageRepo.findOne({ where: { id: messageId, companyId, isDeleted: false } });
    if (!msg) throw new NotFoundException('Message not found.');
    await this.assertAccess(companyId, msg.channelId, user.id);

    if (body.content !== undefined) {
      if (msg.senderUserId !== user.id) {
        throw new ForbiddenException('You can only edit your own messages.');
      }
      const next = String(body.content).trim();
      if (!next) throw new BadRequestException('Message content cannot be empty.');
      msg.content = next;
      msg.isEdited = true;
    }

    if (body.isPinned !== undefined) {
      msg.isPinned = Boolean(body.isPinned);
    }

    const saved = await this.messageRepo.save(msg);
    const payload = {
      ...saved,
      createdAt: saved.createdAt.toISOString(),
      updatedAt: saved.updatedAt.toISOString(),
    };
    this.gateway.sendToChannel(msg.channelId, 'team_chat:update', payload);
    return payload;
  }

  async deleteMessage(companyId: string, messageId: string, user: any) {
    const msg = await this.messageRepo.findOne({ where: { id: messageId, companyId, isDeleted: false } });
    if (!msg) throw new NotFoundException('Message not found.');
    if (msg.senderUserId !== user.id) {
      throw new ForbiddenException('You can only delete your own messages.');
    }
    msg.isDeleted = true;
    await this.messageRepo.save(msg);
    this.gateway.sendToChannel(msg.channelId, 'team_chat:delete', { id: msg.id, channelId: msg.channelId, parentId: msg.parentId });
    return { ok: true };
  }

  async toggleReaction(companyId: string, messageId: string, userId: string, emoji: string) {
    const clean = String(emoji || '').trim();
    if (!clean) throw new BadRequestException('Emoji is required.');
    const msg = await this.messageRepo.findOne({ where: { id: messageId, companyId, isDeleted: false } });
    if (!msg) throw new NotFoundException('Message not found.');
    await this.assertAccess(companyId, msg.channelId, userId);

    const reactions: Record<string, string[]> = { ...(msg.reactions || {}) };
    const users = new Set<string>(reactions[clean] || []);
    if (users.has(userId)) {
      users.delete(userId);
    } else {
      users.add(userId);
    }
    if (users.size === 0) {
      delete reactions[clean];
    } else {
      reactions[clean] = Array.from(users);
    }

    msg.reactions = reactions;
    const saved = await this.messageRepo.save(msg);
    const payload = { id: saved.id, channelId: saved.channelId, parentId: saved.parentId, reactions: saved.reactions };
    this.gateway.sendToChannel(msg.channelId, 'team_chat:reaction', payload);
    return payload;
  }

  async getChannelMembers(companyId: string, channelId: string, userId: string) {
    await this.assertAccess(companyId, channelId, userId);
    const members = await this.memberRepo.find({ where: { channelId } });
    return members.map((m) => ({ userId: m.userId, role: m.role, joinedAt: m.joinedAt }));
  }
}
