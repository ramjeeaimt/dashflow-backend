import {
  AbilityBuilder,
  createMongoAbility,
  MongoAbility,
  ExtractSubjectType,
  InferSubjects,
} from '@casl/ability';
import { Injectable } from '@nestjs/common';
import { User } from '../users/user.entity';
import { Role } from './role.entity';
import { companyIdOf, isAdminRole, isPlatformAdmin, rolesInCompany } from '../../common/platform';

export enum Action {
  Manage = 'manage',
  Create = 'create',
  Read = 'read',
  Update = 'update',
  Delete = 'delete',
}

export type Subjects = any;

export type AppAbility = MongoAbility<[Action, Subjects]>;

const PLACEHOLDER = /^\$\{user\.([A-Za-z0-9_]+)\}$/;
const ANY_PLACEHOLDER = /\$\{user\.([A-Za-z0-9_]+)\}/g;
// A placeholder written without quotes (`{"age": ${user.age}}`) is quoted
// first so the text parses; the value then goes back in with its own type.
const BARE_PLACEHOLDER = /(?<!")\$\{user\.([A-Za-z0-9_]+)\}(?!")/g;

/**
 * A permission's conditions with `${user.field}` placeholders filled in. The
 * JSON is parsed first and only whole string values are swapped, so a quote in
 * a user's own field (a name, say) can never change the rule. Bad JSON: null.
 */
function conditionsFor(permission: { id?: string; conditions?: string }, user: any): any {
  let parsed: any;
  try {
    parsed = JSON.parse(String(permission.conditions).replace(BARE_PLACEHOLDER, '"${user.$1}"'));
  } catch (e) {
    console.error(`Failed to parse conditions for permission ${permission.id}:`, e);
    return null;
  }
  const fill = (value: any): any => {
    if (typeof value === 'string') {
      const match = value.match(PLACEHOLDER);
      if (match) return user?.[match[1]] ?? null;
      return value.replace(ANY_PLACEHOLDER, (_m, field) => String(user?.[field] ?? ''));
    }
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)]));
    }
    return value;
  };
  return fill(parsed);
}

@Injectable()
export class AbilityFactory {
  createForUser(user: User) {
    const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
    // Only the active company's roles count (plus global and shared ones). A
    // user loaded fresh from the database carries every company's roles, so
    // filter here too, not only in JwtStrategy.
    const companyId = companyIdOf(user);
    const roles: Role[] = rolesInCompany(user, companyId);
    // Admin by the role's "Admin role" flag or (older data) its name.
    const isAdmin = isPlatformAdmin(user) || roles.some((role) => isAdminRole(role, companyId));

    if (isAdmin) {
      can(Action.Manage, 'all');
      // Explicitly grant attendance to resolve any subject-matching issues
      can(Action.Manage, 'attendance' as any);
    }

    // Baseline rule: All users can read their own employee profile
    if (user.id) {
      can(Action.Read, 'employee' as any, { userId: user.id } as any);
      can(Action.Read, 'payroll' as any);
      // Allow regular employees to create attendance (check-in)
      can(Action.Create, 'attendance' as any, { employeeId: user.id } as any);
      can(Action.Update, 'attendance' as any, { employeeId: user.id } as any);
      // Everyone works on tasks. TasksService limits each person to the tasks
      // they created, are assigned, or that sit in one of their projects.
      can(Action.Read, 'task' as any);
    }

    if (roles.length) {
      roles.forEach((role: Role) => {
        if (role.permissions) {
          role.permissions.forEach((permission) => {
            const action = permission.action as Action;
            const resource = permission.resource;

            if (permission.conditions) {
              const conditions = conditionsFor(permission, user);
              if (conditions) can(action, resource, conditions);
            } else {
              can(action, resource);
            }
          });
        }
      });
    }

    // Process direct permissions
    if (user.permissions) {
      user.permissions.forEach((permission) => {
        const action = permission.action as Action;
        const resource = permission.resource;

        if (permission.conditions) {
          const conditions = conditionsFor(permission, user);
          if (conditions) can(action, resource, conditions);
        } else {
          can(action, resource);
        }
      });
    }

    // Example hardcoded rules for Super Admins if any
    // if (user.isAdmin) {
    //   can(Action.Manage, 'all');
    // }

    return build({
      detectSubjectType: (item) => item.constructor,
    });
  }
}
