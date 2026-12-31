import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { TeamChatService } from './team-chat.service';
import { ChatChannel, ChatChannelMember, ChatMessage } from './team-chat.entities';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { NotificationsService } from '../notifications/notifications.service';

jest.mock('../projects/tasks.service', () => ({
  hasLeft: () => false,
  isUuid: (value: string) => /^[0-9a-f-]{36}$/i.test(value),
}));

describe('Team Chat channel details and access', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const channelId = '22222222-2222-4222-8222-222222222222';
  const ownerId = '33333333-3333-4333-8333-333333333333';
  const targetId = '44444444-4444-4444-8444-444444444444';
  let service: TeamChatService;
  let channel: ChatChannel;
  let membership: ChatChannelMember | null;
  let target: ChatChannelMember;

  const channels = { findOne: jest.fn(), save: jest.fn() };
  const members = { findOne: jest.fn(), find: jest.fn(), delete: jest.fn(), update: jest.fn(), save: jest.fn(), create: jest.fn() };
  const messages = { count: jest.fn(), save: jest.fn(), createQueryBuilder: jest.fn() };
  const employees = { find: jest.fn() };
  const users = { createQueryBuilder: jest.fn() };
  const gateway = { sendToUser: jest.fn(), sendToChannel: jest.fn(), recheck: jest.fn() };
  const notifications = { sendChatPush: jest.fn() };

  beforeEach(() => {
    jest.resetAllMocks();
    channel = { id: channelId, companyId, name: 'engineering', type: 'private', createdByUserId: ownerId, isArchived: false } as ChatChannel;
    membership = { id: 'owner-membership', channelId, userId: ownerId, role: 'owner', isStarred: false } as ChatChannelMember;
    target = { id: 'target-membership', channelId, userId: targetId, role: 'member' } as ChatChannelMember;
    channels.findOne.mockImplementation(async ({ where }) => where.companyId === companyId ? channel : null);
    channels.save.mockImplementation(async (value) => value);
    members.findOne.mockImplementation(async ({ where }) => where.userId === ownerId ? membership : target);
    members.find.mockResolvedValue([target]);
    members.create.mockImplementation((value) => value);
    employees.find.mockResolvedValue([]);
    messages.count.mockResolvedValue(4);
    const peopleQuery = { leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), getMany: jest.fn().mockResolvedValue([]) };
    users.createQueryBuilder.mockReturnValue(peopleQuery);
    service = new TeamChatService(
      channels as unknown as Repository<ChatChannel>, members as unknown as Repository<ChatChannelMember>,
      messages as unknown as Repository<ChatMessage>, employees as unknown as Repository<Employee>,
      users as unknown as Repository<User>, gateway as unknown as NotificationsGateway,
      notifications as unknown as NotificationsService,
    );
  });

  it('does not expose private details to someone outside the channel', async () => {
    membership = null;
    await expect(service.getChannelDetail(companyId, channelId, ownerId)).rejects.toBeInstanceOf(ForbiddenException);
    expect(messages.count).not.toHaveBeenCalled();
  });

  it('does not expose a channel from another company', async () => {
    await expect(service.getChannelDetail('another-company', channelId, ownerId)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects changes from ordinary members', async () => {
    membership!.role = 'member';
    await expect(service.updateChannel(companyId, channelId, ownerId, { topic: 'Release' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(channels.save).not.toHaveBeenCalled();
  });

  it('lets the owner rename, set metadata, and archive the channel', async () => {
    const detail = await service.updateChannel(companyId, channelId, ownerId, { name: '#Release Team', topic: 'Ship v2', description: 'Release planning', isArchived: true });
    expect(channels.save).toHaveBeenCalledWith(expect.objectContaining({ name: 'release-team', topic: 'Ship v2', description: 'Release planning', isArchived: true }));
    expect(detail.canManage).toBe(true);
    expect(gateway.sendToUser).toHaveBeenCalledWith(targetId, 'team_chat:channel', { action: 'updated', channelId });
  });

  it('validates metadata lengths before saving', async () => {
    await expect(service.updateChannel(companyId, channelId, ownerId, { topic: 'x'.repeat(256) })).rejects.toBeInstanceOf(BadRequestException);
    expect(channels.save).not.toHaveBeenCalled();
  });

  it('blocks posting and invitations while archived', async () => {
    channel.isArchived = true;
    await expect(service.sendMessage(companyId, channelId, { id: ownerId }, { content: 'hello' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.addMembers(companyId, channelId, ownerId, [targetId])).rejects.toBeInstanceOf(BadRequestException);
    expect(messages.save).not.toHaveBeenCalled();
  });

  it('removes private members and rechecks their live access', async () => {
    await service.removeMember(companyId, channelId, ownerId, targetId);
    expect(members.delete).toHaveBeenCalledWith(target.id);
    expect(gateway.recheck).toHaveBeenCalledWith(targetId);
    expect(gateway.sendToUser).toHaveBeenCalledWith(targetId, 'team_chat:channel', { action: 'removed', channelId });
  });

  it('protects the channel owner from removal', async () => {
    await expect(service.removeMember(companyId, channelId, ownerId, ownerId)).rejects.toBeInstanceOf(BadRequestException);
    expect(members.delete).not.toHaveBeenCalled();
  });

  it('does not pretend removing a public member revokes public access', async () => {
    channel.type = 'public';
    await expect(service.removeMember(companyId, channelId, ownerId, targetId)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('keeps favorites scoped to the requesting user', async () => {
    await service.updatePreferences(companyId, channelId, ownerId, { isStarred: true });
    expect(members.update).toHaveBeenCalledWith('owner-membership', { isStarred: true });
    expect(gateway.sendToUser).toHaveBeenCalledWith(ownerId, 'team_chat:channel', { action: 'preferences', channelId });
    expect(channels.save).not.toHaveBeenCalled();
  });

  it.each([
    { search: 'release' }, { pinnedOnly: true }, { filesOnly: true },
  ])('includes thread replies in channel history filters: %j', async (filter) => {
    const query = {
      where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(), take: jest.fn().mockReturnThis(), getMany: jest.fn().mockResolvedValue([]),
    };
    messages.createQueryBuilder.mockReturnValue(query);
    await service.getMessages(companyId, channelId, ownerId, filter);
    expect(query.where).toHaveBeenCalledWith('m.channelId = :channelId', { channelId });
    expect(query.andWhere).toHaveBeenCalledWith('m.isDeleted = false');
    expect(query.andWhere).not.toHaveBeenCalledWith('m.parentId IS NULL');
    expect(query.take).toHaveBeenCalledWith(200);
  });
});
