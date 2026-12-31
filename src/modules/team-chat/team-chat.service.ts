import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, In, Repository } from 'typeorm';
import {
  ChatAttachment,
  ChatChannel,
  ChatChannelMember,
  ChatMessage,
} from './team-chat.entities';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { hasLeft, isUuid } from '../projects/tasks.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { NotificationsService } from '../notifications/notifications.service';

const PAGE_SIZE = 200;
const MAX_TEXT = 8000;

@Injectable()
export class TeamChatService implements OnModuleInit {
  constructor(
    @InjectRepository(ChatChannel)
    private readonly channelRepo: Repository<ChatChannel>,
    @InjectRepository(ChatChannelMember)
    private readonly memberRepo: Repository<ChatChannelMember>,
    @InjectRepository(ChatMessage)
    private readonly messageRepo: Repository<ChatMessage>,
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly gateway: NotificationsGateway,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit() {
    this.gateway.useChannelRule((channelId, user) => this.canRead(channelId, user));
  }

  private displayName(user: any): string {
    const full = `${user?.firstName || ''} ${user?.lastName || ''}`.trim();
    return full || user?.name || user?.email || 'Teammate';
  }

  private channelName(value: unknown): string {
    const name = String(value || '').trim().toLowerCase().replace(/^#/, '')
      .replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '');
    if (!name || name.length > 120) throw new BadRequestException('Use a channel name between 1 and 120 characters.');
    return name;
  }

  private channelText(value: unknown): string | null {
    const text = String(value ?? '').trim();
    if (text.length > 255) throw new BadRequestException('Topic and description can be up to 255 characters.');
    return text || null;
  }

  /**
   * Everyone linked to the company: employees, plus admins without an employee
   * record. `active` is false for people who left or whose login is off.
   */
  private async people(companyId: string) {
    const [users, employees] = await Promise.all([
      this.userRepo
        .createQueryBuilder('u')
        .leftJoin('u.company', 'main')
        .leftJoin('u.companies', 'extra')
        .where('main.id = :companyId OR extra.id = :companyId', { companyId })
        .getMany(),
      this.employeeRepo.find({ where: { companyId }, relations: ['user', 'designation'] }),
    ]);
    const byId = new Map<string, any>(users.map((u) => [u.id, u]));
    const jobs = new Map<string, Employee[]>();
    for (const e of employees) {
      if (!e.user?.id) continue;
      byId.set(e.user.id, e.user);
      jobs.set(e.user.id, [...(jobs.get(e.user.id) || []), e]);
    }
    return [...byId.values()].map((u) => {
      const mine = jobs.get(u.id) || [];
      const current = mine.find((e) => !hasLeft(e));
      return {
        id: u.id as string,
        name: this.displayName(u),
        email: (u.email as string) || null,
        avatar: (current?.avatar as string) || null,
        designation: current?.designation?.name || null,
        active: u.isActive !== false && (!mine.length || !!current),
      };
    });
  }

  /** Of these user ids, the ones who work in this company today. */
  private async onlyColleagues(companyId: string, userIds: unknown): Promise<string[]> {
    const wanted = new Set((Array.isArray(userIds) ? userIds : []).map(String));
    if (!wanted.size) return [];
    return (await this.people(companyId)).filter((p) => p.active && wanted.has(p.id)).map((p) => p.id);
  }

  /** A login shared with another company must not open the chat of one they left. */
  private async assertWorksHere(companyId: string, userId: string): Promise<void> {
    const mine = await this.employeeRepo.find({ where: { companyId, userId } });
    if (mine.length && mine.every(hasLeft)) {
      throw new ForbiddenException('You no longer work in this company.');
    }
  }

  /** Used by the live socket before someone enters a channel. */
  private async canRead(channelId: string, user: any): Promise<boolean> {
    if (!isUuid(channelId) || !user?.company?.id) return false;
    try {
      await this.assertAccess(user.company.id, channelId, user.id);
      return true;
    } catch {
      return false;
    }
  }

  /** Replies hang off the first message of a thread in the same channel. */
  private async threadRoot(channelId: string, parentId: string): Promise<string> {
    const parent = isUuid(parentId)
      ? await this.messageRepo.findOne({ where: { id: parentId, channelId, isDeleted: false } })
      : null;
    if (!parent) throw new NotFoundException('The message you are replying to is gone.');
    return parent.parentId || parent.id;
  }

  /** Only web links are kept, so a "file" can never be a script. */
  private cleanAttachments(raw: unknown): ChatAttachment[] {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((a) => typeof a?.url === 'string' && /^https:\/\//i.test(a.url))
      .slice(0, 10)
      .map((a) => ({
        url: a.url,
        name: String(a.name || 'file').slice(0, 200),
        mimeType: String(a.mimeType || 'application/octet-stream').slice(0, 120),
        size: Number(a.size) || 0,
      }));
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
    await this.assertWorksHere(companyId, userId);
    await this.ensureDefaultChannels(companyId, userId);

    const [allChannels, myMemberships, people] = await Promise.all([
      this.channelRepo.find({ where: { companyId }, order: { createdAt: 'ASC' } }),
      this.memberRepo.find({ where: { userId } }),
      this.people(companyId),
    ]);

    const memberChannelIds = new Set(myMemberships.map((m) => m.channelId));
    const membershipByChannel = new Map(myMemberships.map((m) => [m.channelId, m]));

    const userMap = new Map(people.map((p) => [p.id, p]));

    const visibleChannels = allChannels.filter(
      (c) => c.type === 'public' || memberChannelIds.has(c.id),
    );

    const dmChannelIds = visibleChannels.filter((c) => c.type === 'dm').map((c) => c.id);
    const dmMembers = dmChannelIds.length
      ? await this.memberRepo.find({ where: { channelId: In(dmChannelIds) } })
      : [];

    // A newcomer should not see years of old messages counted as unread.
    const joinedAt = user.createdAt ? new Date(user.createdAt) : new Date(0);
    const channels: any[] = [];
    const dms: any[] = [];

    for (const ch of visibleChannels) {
      const membership = membershipByChannel.get(ch.id);
      const lastReadAt = membership?.lastReadAt || joinedAt;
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
          isStarred: membership?.isStarred || false,
          isMuted: membership?.isMuted || false,
        });
      } else {
        channels.push({
          id: ch.id,
          name: ch.name,
          description: ch.description,
          topic: ch.topic,
          isArchived: ch.isArchived,
          isStarred: membership?.isStarred || false,
          isMuted: membership?.isMuted || false,
          type: ch.type,
          isMember: memberChannelIds.has(ch.id),
          canManage: membership?.role === 'owner',
          unreadCount,
          createdAt: ch.createdAt.toISOString(),
        });
      }
    }

    return {
      channels,
      dms,
      // People who left stay named in old conversations but cannot be picked.
      members: people
        .filter((p) => p.active)
        .map(({ active, ...person }) => person)
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async createChannel(
    companyId: string,
    user: any,
    body: { name?: string; description?: string; topic?: string; type?: 'public' | 'private'; memberIds?: string[] },
  ) {
    const cleanName = this.channelName(body?.name);
    const description = this.channelText(body?.description);
    const topic = this.channelText(body?.topic);

    const type = body?.type === 'private' ? 'private' : 'public';
    await this.assertWorksHere(companyId, user.id);
    const invited = await this.onlyColleagues(companyId, body?.memberIds);
    const ch = await this.channelRepo.save(
      this.channelRepo.create({
        companyId,
        name: cleanName,
        description,
        topic,
        type,
        createdByUserId: user.id,
      }),
    );

    const uniqueMembers = new Set<string>([user.id, ...invited]);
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

    this.announceInvite(ch, user, Array.from(uniqueMembers), 'created');
    return ch;
  }

  async openDm(companyId: string, user: any, targetUserId: string) {
    if (!targetUserId) throw new BadRequestException('targetUserId is required.');
    await this.assertWorksHere(companyId, user.id);
    const sorted = [user.id, targetUserId].sort();
    const dmKey = `${sorted[0]}:${sorted[1]}`;

    let existing = await this.channelRepo.findOne({ where: { companyId, type: 'dm', dmKey } });
    if (existing) return existing;
    if (targetUserId !== user.id && !(await this.onlyColleagues(companyId, [targetUserId])).length) {
      throw new NotFoundException('That person is not in your company.');
    }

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
    await this.assertWorksHere(companyId, userId);
    const member = await this.memberRepo.findOne({ where: { channelId, userId } });
    if (ch.type !== 'public' && !member) {
      throw new ForbiddenException('You are not a member of this channel.');
    }
    return { ch, member };
  }

  async getChannelDetail(companyId: string, channelId: string, userId: string) {
    const { ch, member } = await this.assertAccess(companyId, channelId, userId);
    const [members, people, messageCount] = await Promise.all([
      this.memberRepo.find({ where: { channelId }, order: { joinedAt: 'ASC' } }),
      this.people(companyId),
      this.messageRepo.count({ where: { channelId, isDeleted: false } }),
    ]);
    const byId = new Map(people.map((person) => [person.id, person]));
    return {
      ...ch,
      canManage: ch.type !== 'dm' && member?.role === 'owner',
      isStarred: member?.isStarred || false,
      isMuted: member?.isMuted || false,
      messageCount,
      creatorName: ch.createdByUserId ? byId.get(ch.createdByUserId)?.name || 'Former teammate' : 'Teammate',
      members: members.map((entry) => ({
        userId: entry.userId, role: entry.role, joinedAt: entry.joinedAt,
        name: byId.get(entry.userId)?.name || 'Former teammate',
        avatar: byId.get(entry.userId)?.avatar || null,
        designation: byId.get(entry.userId)?.designation || null,
        active: byId.get(entry.userId)?.active || false,
      })),
    };
  }

  async updateChannel(
    companyId: string, channelId: string, userId: string,
    body: { name?: string; description?: string; topic?: string; isArchived?: boolean },
  ) {
    const { ch, member } = await this.assertAccess(companyId, channelId, userId);
    if (ch.type === 'dm' || member?.role !== 'owner') {
      throw new ForbiddenException('Only the channel owner can change channel details.');
    }
    if (body.name !== undefined) ch.name = this.channelName(body.name);
    if (body.description !== undefined) ch.description = this.channelText(body.description);
    if (body.topic !== undefined) ch.topic = this.channelText(body.topic);
    if (body.isArchived !== undefined) {
      if (typeof body.isArchived !== 'boolean') throw new BadRequestException('isArchived must be a boolean.');
      ch.isArchived = body.isArchived;
    }
    await this.channelRepo.save(ch);
    await this.notifyChannelMembers(channelId, 'updated');
    return this.getChannelDetail(companyId, channelId, userId);
  }

  private async notifyChannelMembers(channelId: string, action: string) {
    const payload = { action, channelId };
    this.gateway.sendToChannel(channelId, 'team_chat:channel', payload);
    const members = await this.memberRepo.find({ where: { channelId } });
    for (const member of members) this.gateway.sendToUser(member.userId, 'team_chat:channel', payload);
  }

  async updatePreferences(
    companyId: string,
    channelId: string,
    userId: string,
    body: { isStarred?: boolean; isMuted?: boolean },
  ) {
    const { member } = await this.assertAccess(companyId, channelId, userId);
    const patch: { isStarred?: boolean; isMuted?: boolean } = {};
    if (body?.isStarred !== undefined) {
      if (typeof body.isStarred !== 'boolean') throw new BadRequestException('isStarred must be a boolean.');
      patch.isStarred = body.isStarred;
    }
    if (body?.isMuted !== undefined) {
      if (typeof body.isMuted !== 'boolean') throw new BadRequestException('isMuted must be a boolean.');
      patch.isMuted = body.isMuted;
    }
    if (!Object.keys(patch).length) throw new BadRequestException('isStarred or isMuted must be a boolean.');
    if (member) await this.memberRepo.update(member.id, patch);
    else await this.memberRepo.save(this.memberRepo.create({ channelId, userId, role: 'member', ...patch }));
    this.gateway.sendToUser(userId, 'team_chat:channel', { action: 'preferences', channelId });
    return patch;
  }

  /** "X added you to #channel": live event for the website toast, and a phone push. */
  private announceInvite(ch: ChatChannel, by: any, userIds: string[], action: 'created' | 'added') {
    const byName = this.displayName(by);
    const invited = userIds.filter((uid) => uid && uid !== by?.id);
    for (const uid of userIds) {
      this.gateway.sendToUser(uid, 'team_chat:channel', {
        action,
        channelId: ch.id,
        channelName: ch.name,
        channelType: ch.type,
        byUserId: by?.id || null,
        byName,
      });
    }
    if (!invited.length) return;
    const title = ch.type === 'dm' ? `${byName} started a conversation with you` : `${byName} added you to #${ch.name}`;
    this.notifications
      .sendChatPush(invited, title, 'Open Team Chat to read it.', { kind: 'team_chat', channelId: ch.id, messageId: '' })
      .catch(() => undefined);
  }

  async removeMember(companyId: string, channelId: string, userId: string, targetUserId: string) {
    const { ch, member } = await this.assertAccess(companyId, channelId, userId);
    if (ch.type !== 'private' || member?.role !== 'owner') {
      throw new ForbiddenException('Only the owner can remove members from a private channel.');
    }
    const target = await this.memberRepo.findOne({ where: { channelId, userId: targetUserId } });
    if (!target) throw new NotFoundException('Member not found.');
    if (target.role === 'owner') throw new BadRequestException('The channel owner cannot be removed.');
    await this.memberRepo.delete(target.id);
    await this.gateway.recheck(targetUserId);
    this.gateway.sendToUser(targetUserId, 'team_chat:channel', { action: 'removed', channelId });
    await this.notifyChannelMembers(channelId, 'members');
    return { ok: true };
  }

  async addMembers(companyId: string, channelId: string, userId: string, userIds: string[]) {
    const { ch, member } = await this.assertAccess(companyId, channelId, userId);
    if (ch.type === 'dm') {
      // Anyone added would be able to read everything the two already wrote.
      throw new BadRequestException('A direct message is between two people. Create a private channel instead.');
    }
    if (ch.isArchived) throw new BadRequestException('Restore this channel before adding members.');
    if (ch.type === 'private' && member?.role !== 'owner') throw new ForbiddenException('Only the owner can invite members to a private channel.');
    const colleagues = await this.onlyColleagues(companyId, userIds);
    const existing = await this.memberRepo.find({ where: { channelId } });
    const existingSet = new Set(existing.map((m) => m.userId));
    const toAdd = colleagues.filter((uid) => !existingSet.has(uid));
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
      const by = await this.userRepo.findOne({ where: { id: userId } });
      this.announceInvite(ch, by || { id: userId }, toAdd, 'added');
    }
    await this.notifyChannelMembers(channelId, 'members');
    return { ok: true, added: toAdd.length };
  }

  async getMessages(
    companyId: string,
    channelId: string,
    userId: string,
    opts?: { parentId?: string; search?: string; before?: string; pinnedOnly?: boolean; filesOnly?: boolean; messageId?: string },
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

    if (opts?.parentId && !isUuid(opts.parentId)) return [];
    if (opts?.messageId && !isUuid(opts.messageId)) return [];
    const qb = this.messageRepo
      .createQueryBuilder('m')
      .where('m.channelId = :channelId', { channelId })
      .andWhere('m.isDeleted = false');

    if (opts?.parentId) {
      qb.andWhere('m.parentId = :parentId', { parentId: opts.parentId });
    } else if (!opts?.search?.trim() && !opts?.pinnedOnly && !opts?.filesOnly && !opts?.messageId) {
      qb.andWhere('m.parentId IS NULL');
    }

    if (opts?.pinnedOnly) qb.andWhere('m.isPinned = true');
    if (opts?.filesOnly) qb.andWhere("m.attachments IS NOT NULL AND m.attachments != '[]'");
    if (opts?.messageId) qb.andWhere('m.id = :messageId', { messageId: opts.messageId });

    if (opts?.search?.trim()) {
      qb.andWhere(new Brackets((search) => {
        search.where('LOWER(m.content) LIKE :q').orWhere('LOWER(m.senderName) LIKE :q');
      }), { q: `%${opts.search.trim().toLowerCase()}%` });
    }

    const before = opts?.before ? new Date(opts.before) : null;
    if (before && !Number.isNaN(before.getTime())) qb.andWhere('m.createdAt < :before', { before: before.toISOString() });

    // The newest page, shown oldest first. Pass `before` for the page above it.
    const messages = (await qb.orderBy('m.createdAt', 'DESC').take(PAGE_SIZE).getMany()).reverse();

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

  /** Members whose full name follows an "@" in the text (the composer inserts "@First Last "). */
  private async mentionedUserIds(content: string, userIds: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (!content.includes('@') || !userIds.length) return out;
    const text = content.toLowerCase();
    const users = await this.userRepo.find({ where: { id: In(userIds) } });
    for (const u of users) {
      const name = this.displayName(u).toLowerCase();
      if (name && text.includes(`@${name}`)) out.add(u.id);
    }
    if (/(^|\s)@(channel|here|everyone)\b/.test(text)) userIds.forEach((id) => out.add(id));
    return out;
  }

  /** Phone push for a new chat message. A mention gets its own title. Never blocks sending. */
  private pushChat(
    userIds: string[],
    mentioned: Set<string>,
    senderName: string,
    where: string,
    preview: string,
    channelId: string,
    messageId: string,
  ) {
    if (!userIds.length) return;
    const data = { kind: 'team_chat', channelId, messageId };
    const tagged = userIds.filter((id) => mentioned.has(id));
    const rest = userIds.filter((id) => !mentioned.has(id));
    const send = (ids: string[], title: string) =>
      this.notifications.sendChatPush(ids, title, preview, data).catch(() => undefined);
    if (tagged.length) send(tagged, `${senderName} mentioned you · ${where}`);
    if (rest.length) send(rest, where === 'Direct message' ? senderName : `${senderName} · ${where}`);
  }

  async sendMessage(
    companyId: string,
    channelId: string,
    user: any,
    body: { content?: string; parentId?: string | null; attachments?: ChatAttachment[] },
  ) {
    const { ch, member } = await this.assertAccess(companyId, channelId, user.id);
    if (ch.isArchived) throw new BadRequestException('This channel is archived. Restore it to send messages.');
    if (ch.type === 'dm' && ch.dmKey) {
      const peer = ch.dmKey.split(':').find((id) => id !== user.id);
      if (peer && !(await this.onlyColleagues(companyId, [peer])).length) {
        throw new ForbiddenException('This person is no longer in your company.');
      }
    }
    if (!member) {
      await this.memberRepo.save(
        this.memberRepo.create({ channelId, userId: user.id, role: 'member', lastReadAt: new Date() }),
      );
    }

    const content = String(body?.content || '').trim();
    if (content.length > MAX_TEXT) throw new BadRequestException(`Messages can be up to ${MAX_TEXT} characters.`);
    const attachments = this.cleanAttachments(body?.attachments);
    if (!content && attachments.length === 0) {
      throw new BadRequestException('Message content or attachment is required.');
    }

    const parentId = body?.parentId ? await this.threadRoot(channelId, body.parentId) : null;

    const saved = await this.messageRepo.save(
      this.messageRepo.create({
        channelId,
        companyId,
        senderUserId: user.id,
        senderName: this.displayName(user),
        senderAvatar: user?.avatar || user?.profileImage || null,
        parentId,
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

    // Notify the other channel members: live event for the badge, toast and
    // sound on the website, and a phone push. Never the sender.
    const members = await this.memberRepo.find({ where: { channelId } });
    const others = [...new Set(members.map((m) => m.userId).filter((id) => id && id !== user.id))];
    const preview = content.slice(0, 120) || 'Sent an attachment';
    const mentioned = await this.mentionedUserIds(content, others);
    const muted = new Set(members.filter((m) => m.isMuted).map((m) => m.userId));
    const where = ch.type === 'dm' ? 'Direct message' : `#${ch.name}`;
    for (const userId of others) {
      this.gateway.sendToUser(userId, 'team_chat:unread', {
        channelId,
        channelName: ch.name,
        channelType: ch.type,
        messageId: saved.id,
        parentId,
        senderUserId: user.id,
        senderName: saved.senderName,
        preview: preview.slice(0, 80),
        mentioned: mentioned.has(userId),
        muted: muted.has(userId),
      });
    }
    // Muted members only hear about it when they are @mentioned.
    const audible = others.filter((id) => !muted.has(id) || mentioned.has(id));
    this.pushChat(audible, mentioned, saved.senderName, where, preview, channelId, saved.id);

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
      if (next.length > MAX_TEXT) throw new BadRequestException(`Messages can be up to ${MAX_TEXT} characters.`);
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
    await this.assertAccess(companyId, msg.channelId, user.id);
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
