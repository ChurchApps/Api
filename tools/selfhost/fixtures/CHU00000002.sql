INSERT INTO giving_funds (id, churchId, name, taxDeductible, removed, productId) VALUES
('FUN00000011', 'CHU00000002', 'General Fund', 1, 0, NULL),
('FUN00000012', 'CHU00000002', 'Building Fund', 1, 0, NULL);

INSERT INTO giving_gateways (id, churchId, provider, publicKey, privateKey, webhookKey, productId, payFees, currency) VALUES
('GAT00000002', 'CHU00000002', 'Paystack', 'pk_test_local_fixture', '', '', '', 0, 'GHS');

INSERT INTO membership_campuses (id, churchId, name, address1, city, state, zip, timezone, removed) VALUES
('CAM00000002', 'CHU00000002', 'Accra Campus', '12 Liberation Road', 'Accra', 'GA', 'GA-107', 'Africa/Accra', 0);

INSERT INTO membership_households (id, churchId, name) VALUES
('HOU00000098', 'CHU00000002', 'User Family');

INSERT INTO membership_people (id, churchId, displayName, firstName, middleName, lastName, prefix, suffix, gender, maritalStatus, birthDate, email, householdId, householdRole, membershipStatus, homePhone, mobilePhone, workPhone, address1, city, state, zip, removed, campusId) VALUES
('PER00000098', 'CHU00000002', 'Demo User', 'Demo', NULL, 'User', 'Mr.', NULL, 'Male', 'Married', '1990-01-01', 'demo@b1.church', 'HOU00000098', 'Head', 'Member', NULL, NULL, NULL, '12 Liberation Road', 'Accra', 'GA', 'GA-107', 0, 'CAM00000002');

INSERT INTO membership_roles (id, churchId, name) VALUES
('ROL00000098', 'CHU00000002', 'Domain Admins');

INSERT INTO membership_rolePermissions (id, churchId, roleId, apiName, contentType, action) VALUES
('RPM00000096', 'CHU00000002', 'ROL00000098', 'MembershipApi', 'Domain', 'Admin');

INSERT INTO membership_roleMembers (id, churchId, roleId, userId, dateAdded) VALUES
('RME00000098', 'CHU00000002', 'ROL00000098', 'USR00000001', '2024-01-01 00:00:00');
