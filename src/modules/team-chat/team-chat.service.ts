import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, EntityManager, In, Repository } from 'typeorm';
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
import { ourChatFile } from '../project-chat/chat-files';

const PAGE_SIZE = 200;
const MAX_TEXT = 8000;
/** Longest emoji key we store (a few code points, e.g. a flag or a skin-tone emoji). */
const MAX_EMOJI = 16;
/** In channels up to this size anyone may use @channel / @here / @everyone; above it only owners. */
const BROADCAST_FREE_MAX_MEMBERS = 20;
/** How long the company people list is reused for bootstrap. */
const PEOPLE_CACHE_MS = 30_000;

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
  private readonly peopleCache = new Map<string, { at: number; list: Promise<any[]> }>();

  /** The whole list, reused for 30 seconds (bootstrap is reloaded often). */
  private people(companyId: string) {
    const hit = this.peopleCache.get(companyId);
    if (hit && Date.now() - hit.at < PEOPLE_CACHE_MS) return hit.list;
    if (this.peopleCache.size > 500) this.peopleCache.clear();
    const list = this.loadPeople(companyId);
    this.peopleCache.set(companyId, { at: Date.now(), list });
    list.catch(() => this.peopleCache.delete(companyId));
    return list;
  }

  /**
   * Everyone linked to the company, or only `ids` of them. Permission checks
   * pass `ids` so they never load the whole company.
   */
  private async loadPeople(companyId: string, ids?: string[]) {
    const only = ids ? [...new Set(ids.filter((id) => isUuid(id)))] : null;
    if (only && !only.length) return [];
    const [users, employees] = await Promise.all([
      this.userRepo
        .createQueryBuilder('u')
        .leftJoin('u.company', 'main')
        .leftJoin('u.companies', 'extra')
        .where(
          only
            ? '(main.id = :companyId OR extra.id = :companyId) AND u.id IN (:...only)'
            : 'main.id = :companyId OR extra.id = :companyId',
          only ? { companyId, only } : { companyId },
        )
        .getMany(),
      this.employeeRepo.find({
        where: only ? { companyId, userId: In(only) } : { companyId },
        relations: ['user', 'designation'],
      }),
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
    return (await this.loadPeople(companyId, [...wanted])).filter((p) => p.active && wanted.has(p.id)).map((p) => p.id);
  }

  /** A login shared with another company must not open the chat of one they left. */
  private async assertWorksHere(companyId: string, userId: string): Promise<void> {
    const mine = await this.employeeRepo.find({ where: { companyId, userId } });
    if (mine.length && mine.every(hasLeft)) {
      throw new ForbiddenException('You no longer work in this company.');
    }
  }

  /** Uploads are for people who still work in the company. */
  async assertCanUpload(companyId: string, userId: string): Promise<void> {
    await this.assertWorksHere(companyId, userId);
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

  /**
   * Only files stored on our Cloudinary account are kept, and the type comes
   * from the stored link, so a "photo" can't be a tracking pixel or a
   * "report.pdf" a link to another site.
   */
  private cleanAttachments(raw: unknown): ChatAttachment[] {
    if (!Array.isArray(raw)) return [];
    const out: ChatAttachment[] = [];
    for (const a of raw) {
      if (out.length >= 10) break;
      const file = ourChatFile(a?.url);
      if (!file) continue;
      out.push({
        url: file.url,
        name: String(a.name || 'file').slice(0, 200),
        mimeType: file.mime,
        size: Number(a.size) || 0,
      });
    }
    return out;
  }

  private async ensureDefaultChannels(companyId: string, userId: string) {
    const count = await this.channelRepo.count({ where: { companyId, type: 'public' } });
    if (count > 0) return;
    // Two first visits at once must not both create #general and #random.
    await this.channelRepo.manager.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`team-chat-defaults:${companyId}`]);
      if (await em.count(ChatChannel, { where: { companyId, type: 'public' } })) return;
      await this.createDefaultChannels(em, companyId, userId);
    });
  }

  private async createDefaultChannels(em: EntityManager, companyId: string, userId: string) {

    const defaults = [
      { name: 'general', description: 'Company-wide announcements and team chat' },
      { name: 'random', description: 'Casual conversations, ideas, and watercooler chat' },
    ];
    for (const def of defaults) {
      const ch = await em.save(
        em.create(ChatChannel, {
          companyId,
          name: def.name,
          description: def.description,
          type: 'public',
          createdByUserId: userId,
        }),
      );
      await em.save(
        em.create(ChatChannelMember, {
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

    // Unread top-level messages for every visible channel in one query.
    // Thread replies are not counted here, and the apps don't count them live either.
    const unreadRows: { channelId: string; cnt: string }[] = visibleChannels.length
      ? await this.messageRepo.query(
        `SELECT m."channelId" AS "channelId", COUNT(*) AS cnt
           FROM chat_messages m
           LEFT JOIN chat_channel_members mm ON mm."channelId" = m."channelId" AND mm."userId" = $2
          WHERE m."channelId" = ANY($1::uuid[])
            AND m."parentId" IS NULL
            AND m."isDeleted" = false
            AND m."senderUserId" <> $2
            AND m."createdAt" > COALESCE(mm."lastReadAt", $3)
          GROUP BY m."channelId"`,
        [visibleChannels.map((c) => c.id), userId, joinedAt],
      )
      : [];
    const unreadBy = new Map(unreadRows.map((r) => [r.channelId, Number(r.cnt) || 0]));

    for (const ch of visibleChannels) {
      const membership = membershipByChannel.get(ch.id);
      const unreadCount = unreadBy.get(ch.id) || 0;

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

    let ch: ChatChannel;
    try {
      ch = await this.channelRepo.save(
        this.channelRepo.create({
          companyId,
          name: 'Direct Message',
          type: 'dm',
          dmKey,
          createdByUserId: user.id,
        }),
      );
    } catch (err: any) {
      // Both people opened the DM at the same moment: the unique index kept one.
      existing = err?.code === '23505'
        ? await this.channelRepo.findOne({ where: { companyId, type: 'dm', dmKey } })
        : null;
      if (existing) return existing;
      throw err;
    }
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
    const { ch, member: me } = await this.assertAccess(companyId, channelId, userId);
    let member = me;
    const [members, messageCount] = await Promise.all([
      this.memberRepo.find({ where: { channelId }, order: { joinedAt: 'ASC' } }),
      this.messageRepo.count({ where: { channelId, isDeleted: false } }),
    ]);
    const people = await this.loadPeople(
      companyId, [...new Set([...members.map((m) => m.userId), ch.createdByUserId].filter(Boolean) as string[])],
    );
    const byId = new Map(people.map((person) => [person.id, person]));
    // If every owner has left the company, the longest-standing active member takes over.
    if (ch.type !== 'dm' && members.length) {
      const owners = members.filter((m) => m.role === 'owner');
      if (!owners.some((o) => byId.get(o.userId)?.active)) {
        const heir = members.find((m) => m.role !== 'owner' && byId.get(m.userId)?.active);
        if (heir) {
          await this.memberRepo.update(heir.id, { role: 'owner' });
          heir.role = 'owner';
          if (member && member.id === heir.id) member = { ...member, role: 'owner' } as ChatChannelMember;
        }
      }
    }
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

  /**
   * Once per member, to their own room. Anyone who opens a channel becomes a
   * member, so nobody looking at it misses the event, and nobody gets it twice.
   */
  private async notifyChannelMembers(channelId: string, action: string) {
    const payload = { action, channelId };
    const members = await this.memberRepo.find({ where: { channelId } });
    for (const userId of new Set(members.map((m) => m.userId))) {
      this.gateway.sendToUser(userId, 'team_chat:channel', payload);
    }
  }

  /** Leave a channel. An owner who leaves hands the channel to the longest-standing other member. */
  async leaveChannel(companyId: string, channelId: string, userId: string) {
    const { ch, member } = await this.assertAccess(companyId, channelId, userId);
    if (ch.type === 'dm') throw new BadRequestException('You cannot leave a direct message.');
    if (!member) return { ok: true };
    const others = (await this.memberRepo.find({ where: { channelId }, order: { joinedAt: 'ASC' } }))
      .filter((m) => m.userId !== userId);
    if (member.role === 'owner' && !others.some((m) => m.role === 'owner')) {
      if (ch.type === 'private' && !others.length) {
        throw new BadRequestException('You are the only member. Archive the channel instead.');
      }
      const active = others.length
        ? new Set((await this.loadPeople(companyId, others.map((m) => m.userId))).filter((p) => p.active).map((p) => p.id))
        : new Set<string>();
      const heir = others.find((m) => active.has(m.userId)) || others[0];
      if (heir) await this.memberRepo.update(heir.id, { role: 'owner' });
    }
    await this.memberRepo.delete(member.id);
    await this.gateway.recheck(userId);
    this.gateway.sendToUser(userId, 'team_chat:channel', { action: 'left', channelId });
    await this.notifyChannelMembers(channelId, 'members');
    return { ok: true };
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

    // Only opening the channel itself (its newest page) marks it read, not
    // a search, a thread, pinned or files.
    const plainLoad = !opts?.parentId && !opts?.search?.trim() && !opts?.before &&
      !opts?.pinnedOnly && !opts?.filesOnly && !opts?.messageId;
    // Ensure public channel visitor becomes member so unread tracking works
    if (!member) {
      await this.memberRepo.save(
        this.memberRepo.create({ channelId, userId, role: 'member', lastReadAt: new Date() }),
      );
    } else if (plainLoad) {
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

  /**
   * Members whose full name follows an "@" in the text (the composer inserts
   * "@First Last "). The name must end there (space, punctuation or end of
   * text), and the longest name wins, so "@Ram Kumar Singh" does not also
   * tag "Ram Kumar". `broadcast` is true for @channel / @here / @everyone.
   */
  private async mentionedUserIds(content: string, userIds: string[]): Promise<{ direct: Set<string>; broadcast: boolean }> {
    const direct = new Set<string>();
    const text = content.toLowerCase();
    const broadcast = /(^|\s)@(channel|here|everyone)\b/.test(text);
    if (!content.includes('@') || !userIds.length) return { direct, broadcast };
    const users = await this.userRepo.find({ where: { id: In(userIds) } });
    const named = users
      .map((u) => ({ id: u.id, name: this.displayName(u).toLowerCase() }))
      .filter((u) => u.name)
      .sort((a, b) => b.name.length - a.name.length);
    const taken: [number, number][] = [];
    for (const u of named) {
      const needle = `@${u.name}`;
      for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
        const end = at + needle.length;
        if (/[\p{L}\p{N}_]/u.test(text.charAt(end))) continue;
        if (taken.some(([a, b]) => at < b && end > a)) continue;
        taken.push([at, end]);
        direct.add(u.id);
        break;
      }
    }
    return { direct, broadcast };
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
    body: { content?: string; parentId?: string | null; attachments?: ChatAttachment[]; clientMessageId?: string },
  ) {
    const { ch, member } = await this.assertAccess(companyId, channelId, user.id);
    if (ch.isArchived) throw new BadRequestException('This channel is archived. Restore it to send messages.');
    // A resend after a slow reply returns the message already saved, not a second copy.
    const clientMessageId = typeof body?.clientMessageId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.clientMessageId)
      ? body.clientMessageId
      : null;
    if (clientMessageId) {
      const already = await this.messageRepo.findOne({ where: { channelId, senderUserId: user.id, clientMessageId } });
      if (already) return this.messagePayload(already);
    }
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

    let saved: ChatMessage;
    try {
      saved = await this.messageRepo.save(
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
          clientMessageId,
        }),
      );
    } catch (err: any) {
      const already = err?.code === '23505' && clientMessageId
        ? await this.messageRepo.findOne({ where: { channelId, senderUserId: user.id, clientMessageId } })
        : null;
      if (already) return this.messagePayload(already);
      throw err;
    }

    const payload = this.messagePayload(saved);

    this.gateway.sendToChannel(channelId, 'team_chat:message', payload);

    // Notify the other channel members: live event for the badge, toast and
    // sound on the website, and a phone push. Never the sender.
    const members = await this.memberRepo.find({ where: { channelId } });
    const others = [...new Set(members.map((m) => m.userId).filter((id) => id && id !== user.id))];
    const preview = content.slice(0, 120) || 'Sent an attachment';
    const tags = await this.mentionedUserIds(content, others);
    // @channel / @here / @everyone: anyone in small channels, only owners in big ones.
    const mayBroadcast = tags.broadcast &&
      (ch.type === 'dm' || member?.role === 'owner' || members.length <= BROADCAST_FREE_MAX_MEMBERS);
    const mentioned = new Set<string>([...tags.direct, ...(mayBroadcast ? others : [])]);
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
        mentioned: mentioned.has(userId) && (!muted.has(userId) || tags.direct.has(userId)),
        muted: muted.has(userId),
        // Thread replies don't raise channel badges (bootstrap doesn't count them either).
        threadReply: !!parentId,
      });
    }
    // Muted members only hear about it when they are @mentioned by name
    // (@channel does not break through a mute).
    const audible = others.filter((id) => !muted.has(id) || tags.direct.has(id));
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
    const { ch, member } = await this.assertAccess(companyId, msg.channelId, user.id);
    if (ch.isArchived) throw new BadRequestException('This channel is archived. Restore it to change messages.');

    if (body.isPinned !== undefined && msg.senderUserId !== user.id && member?.role !== 'owner' && ch.type !== 'dm') {
      throw new ForbiddenException('Only the sender or the channel owner can pin or unpin this message.');
    }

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
    if (clean.length > MAX_EMOJI || /\s/.test(clean)) throw new BadRequestException('Pick one emoji.');
    const found = await this.messageRepo.findOne({ where: { id: messageId, companyId, isDeleted: false } });
    if (!found) throw new NotFoundException('Message not found.');
    const { ch } = await this.assertAccess(companyId, found.channelId, userId);
    if (ch.isArchived) throw new BadRequestException('This channel is archived. Restore it to react.');

    // Read and write under a row lock, so two people reacting at once both count.
    const saved = await this.messageRepo.manager.transaction(async (em) => {
      const msg = await em.findOne(ChatMessage, {
        where: { id: messageId, companyId, isDeleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      if (!msg) throw new NotFoundException('Message not found.');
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
      return em.save(msg);
    });
    const payload = { id: saved.id, channelId: saved.channelId, parentId: saved.parentId, reactions: saved.reactions };
    this.gateway.sendToChannel(saved.channelId, 'team_chat:reaction', payload);
    return payload;
  }

  private messagePayload(m: ChatMessage) {
    return {
      ...m,
      replyCount: 0,
      createdAt: m.createdAt.toISOString(),
      updatedAt: m.updatedAt.toISOString(),
    };
  }

  async getChannelMembers(companyId: string, channelId: string, userId: string) {
    await this.assertAccess(companyId, channelId, userId);
    const members = await this.memberRepo.find({ where: { channelId } });
    return members.map((m) => ({ userId: m.userId, role: m.role, joinedAt: m.joinedAt }));
  }
}
