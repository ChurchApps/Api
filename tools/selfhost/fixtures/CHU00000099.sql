INSERT INTO membership_households (id, churchId, name) VALUES
('HOU00000099', 'CHU00000099', 'Lessons Admin Family');

INSERT INTO membership_people (id, churchId, displayName, firstName, middleName, lastName, prefix, suffix, gender, maritalStatus, birthDate, email, householdId, householdRole, membershipStatus, homePhone, mobilePhone, workPhone, address1, city, state, zip, removed) VALUES
('PER00000099', 'CHU00000099', 'Lessons Admin', 'Lessons', NULL, 'Admin', 'Mr.', NULL, 'Male', 'Single', '1980-01-01', 'lessons-admin@demo.churchapps.org', 'HOU00000099', 'Head', 'Member', NULL, NULL, NULL, '500 Curriculum Way', 'Springfield', 'IL', '62701', 0);

INSERT INTO membership_roles (id, churchId, name) VALUES
('ROL00000099', 'CHU00000099', 'Domain Admins');

INSERT INTO membership_rolePermissions (id, churchId, roleId, apiName, contentType, action) VALUES
('RPM00000099', 'CHU00000099', 'ROL00000099', 'MembershipApi', 'Domain', 'Admin'),

('RPM00000098', 'CHU00000099', 'ROL00000099', 'LessonsApi', 'Lessons', 'Edit'),
('RPM00000097', 'CHU00000099', 'ROL00000099', 'LessonsApi', 'Schedules', 'Edit');

INSERT INTO membership_roleMembers (id, churchId, roleId, userId, dateAdded) VALUES
('RME00000099', 'CHU00000099', 'ROL00000099', 'USR00000002', '2024-01-01 00:00:00');
