-- Client and invoice screens now need a "client" permission. New companies
-- get read/create/update client on their Manager role (seedDefaultRolesForCompany);
-- this gives the same to every existing role named Manager (any case),
-- including a shared Manager role with no company. Safe to run more than once.
-- Admins can still change it per role in the Roles screen.
-- Roles' permissions are cached in the server: restart it after running this.

-- The permission rows normally exist already (seedPermissions); add any missing.
INSERT INTO permission (id, action, resource, description)
SELECT gen_random_uuid(), a.action, 'client', 'Can ' || a.action || ' client'
  FROM (VALUES ('read'), ('create'), ('update')) AS a(action)
 WHERE NOT EXISTS (
   SELECT 1 FROM permission p WHERE p.action = a.action AND p.resource = 'client'
 );

-- Join table from Role.permissions (@ManyToMany + @JoinTable, TypeORM default name).
INSERT INTO role_permissions_permission ("roleId", "permissionId")
SELECT r.id, p.id
  FROM role r
  JOIN permission p
    ON p.resource = 'client' AND p.action IN ('read', 'create', 'update')
 WHERE lower(trim(r.name)) = 'manager'
ON CONFLICT DO NOTHING;
