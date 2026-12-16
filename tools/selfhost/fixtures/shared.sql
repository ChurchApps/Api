INSERT INTO songDetails (id, praiseChartsId, musicBrainzId, title, artist, album, language, thumbnail, releaseDate, bpm, keySignature, seconds, meter, tones) VALUES

    ('SDT00000001', 'PC123456', 'MB789012', 'What a Beautiful Name', 'Hillsong Worship', 'Let There Be Light', 'en', '/images/songs/what-a-beautiful-name.jpg', '2016-01-01', 75, 'B', 360, '4/4', 'B'),
    ('SDT00000002', 'PC234567', 'MB890123', 'Good Good Father', 'Chris Tomlin', 'Good Good Father', 'en', '/images/songs/good-good-father.jpg', '2014-01-01', 72, 'G', 345, '4/4', 'G'),
    ('SDT00000003', 'PC345678', 'MB901234', 'Reckless Love', 'Cory Asbury', 'Reckless Love', 'en', '/images/songs/reckless-love.jpg', '2017-01-01', 70, 'A', 350, '4/4', 'A'),
    ('SDT00000004', 'PC456789', 'MB012345', 'Build My Life', 'Pat Barrett', 'Build My Life', 'en', '/images/songs/build-my-life.jpg', '2016-01-01', 68, 'E', 355, '4/4', 'E'),
    ('SDT00000005', 'PC567890', 'MB123456', 'Graves Into Gardens', 'Elevation Worship', 'Graves Into Gardens', 'en', '/images/songs/graves-into-gardens.jpg', '2020-01-01', 74, 'F#', 365, '4/4', 'F#'),

    ('SDT00000006', NULL, NULL, 'Amazing Grace', 'John Newton', 'Classic Hymns', 'en', '/images/songs/amazing-grace.jpg', '1779-01-01', 60, 'G', 300, '3/4', 'G'),
    ('SDT00000007', NULL, NULL, 'How Great Thou Art', 'Carl Boberg', 'Classic Hymns', 'en', '/images/songs/how-great-thou-art.jpg', '1885-01-01', 65, 'C', 310, '4/4', 'C'),
    ('SDT00000008', NULL, NULL, 'Great Is Thy Faithfulness', 'Thomas Chisholm', 'Classic Hymns', 'en', '/images/songs/great-is-thy-faithfulness.jpg', '1923-01-01', 63, 'F', 315, '4/4', 'F'),
    ('SDT00000009', NULL, NULL, 'Be Thou My Vision', 'Dallan Forgaill', 'Classic Hymns', 'en', '/images/songs/be-thou-my-vision.jpg', '1905-01-01', 58, 'D', 305, '4/4', 'D'),
    ('SDT00000010', NULL, NULL, 'It Is Well With My Soul', 'Horatio Spafford', 'Classic Hymns', 'en', '/images/songs/it-is-well.jpg', '1873-01-01', 62, 'Eb', 320, '4/4', 'Eb');

INSERT INTO songDetailLinks (id, songDetailId, service, serviceKey, url) VALUES

    ('SDL00000001', 'SDT00000001', 'YouTube', 'nQWFzMvCfLE', 'https://www.youtube.com/watch?v=nQWFzMvCfLE'),
    ('SDL00000002', 'SDT00000001', 'Spotify', '4KuKzIsfbtp6woLL3ZxRhz', 'https://open.spotify.com/track/4KuKzIsfbtp6woLL3ZxRhz'),
    ('SDL00000003', 'SDT00000002', 'YouTube', 'CqybaIesbuA', 'https://www.youtube.com/watch?v=CqybaIesbuA'),
    ('SDL00000004', 'SDT00000002', 'Spotify', '1nKS4IsazxwvBEn3MLxD5A', 'https://open.spotify.com/track/1nKS4IsazxwvBEn3MLxD5A'),
    ('SDL00000005', 'SDT00000003', 'YouTube', 'Sc6SSHuZvQE', 'https://www.youtube.com/watch?v=Sc6SSHuZvQE'),
    ('SDL00000006', 'SDT00000003', 'Spotify', '0k1WhFtVp0rsC1RXGwlFdKnGLwK3G1z', 'https://open.spotify.com/track/0k1WhFtVp0rsC1RXGwlFdKnGLwK3G1z'),
    ('SDL00000007', 'SDT00000004', 'YouTube', 'r49TxokzD9s', 'https://www.youtube.com/watch?v=r49TxokzD9s'),
    ('SDL00000008', 'SDT00000004', 'Spotify', '2IBG8XcWyDR1emlDo0Dm9I', 'https://open.spotify.com/track/2IBG8XcWyDR1emlDo0Dm9I'),
    ('SDL00000009', 'SDT00000005', 'YouTube', 'OuYk3P2erKA', 'https://www.youtube.com/watch?v=OuYk3P2erKA'),
    ('SDL00000010', 'SDT00000005', 'Spotify', '5vLcVysT4bJc4xHMp6hj9t', 'https://open.spotify.com/track/5vLcVysT4bJc4xHMp6hj9t'),

    ('SDL00000011', 'SDT00000006', 'YouTube', 'HsCp5LG_zNE', 'https://www.youtube.com/watch?v=HsCp5LG_zNE'),
    ('SDL00000012', 'SDT00000007', 'YouTube', '1yB5F_3yxyU', 'https://www.youtube.com/watch?v=1yB5F_3yxyU'),
    ('SDL00000013', 'SDT00000008', 'YouTube', '0k1WhFtVp0o', 'https://www.youtube.com/watch?v=0k1WhFtVp0o'),
    ('SDL00000014', 'SDT00000009', 'YouTube', 'jIMhXpFD7Uc', 'https://www.youtube.com/watch?v=jIMhXpFD7Uc'),
    ('SDL00000015', 'SDT00000010', 'YouTube', 'LYY5AYv0M0o', 'https://www.youtube.com/watch?v=LYY5AYv0M0o');

INSERT INTO churches (id, name, subDomain, address1, city, state, zip, country, latitude, longitude) VALUES
('CHU00000001', 'Grace Community Church', 'grace', '123 Main Street', 'Springfield', 'IL', '62701', 'US', 39.7817, -89.6501);

INSERT INTO users (id, email, password, displayName, firstName, lastName, registrationDate) VALUES
('USR00000001', 'demo@b1.church', '$2a$10$qBWddIw2QMUlRrX9/6Cdz.nW.L5FqE45R1NTLF.V71LyhjY6I0lFu', 'Demo User', 'Demo', 'User', '2024-01-01 00:00:00');

INSERT INTO oAuthClients (id, name, clientId, clientSecret, redirectUris, scopes, createdAt) VALUES
('OAC00000001', 'FreePlay (B1Church)', 'nsowldn58dk', '', 'app://freeplay/callback|http://localhost/callback', 'plans offline_access', datetime('now'));

INSERT INTO userChurches (id, userId, churchId, personId) VALUES
('UCH00000001', 'USR00000001', 'CHU00000001', 'PER00000082');

INSERT INTO users (id, email, password, displayName, firstName, lastName, registrationDate) VALUES
('USR00000003', 'tester@b1.church', '$2a$10$qBWddIw2QMUlRrX9/6Cdz.nW.L5FqE45R1NTLF.V71LyhjY6I0lFu', 'Jane User', 'Jane', 'User', '2024-01-01 00:00:00');

INSERT INTO userChurches (id, userId, churchId, personId) VALUES
('UCH00000003', 'USR00000003', 'CHU00000001', 'PER00000083');

INSERT INTO users (id, email, password, displayName, firstName, lastName, registrationDate) VALUES
('USR00000010', 'volunteer@b1.church', '$2a$10$qBWddIw2QMUlRrX9/6Cdz.nW.L5FqE45R1NTLF.V71LyhjY6I0lFu', 'Rachel Martin', 'Rachel', 'Martin', '2024-01-01 00:00:00');

INSERT INTO userChurches (id, userId, churchId, personId) VALUES
('UCH00000010', 'USR00000010', 'CHU00000001', 'PER00000069');

INSERT INTO users (id, email, password, displayName, firstName, lastName, registrationDate) VALUES
('USR00000011', 'counter@b1.church', '$2a$10$qBWddIw2QMUlRrX9/6Cdz.nW.L5FqE45R1NTLF.V71LyhjY6I0lFu', 'Donald Clark', 'Donald', 'Clark', '2024-01-01 00:00:00');

INSERT INTO userChurches (id, userId, churchId, personId) VALUES
('UCH00000011', 'USR00000011', 'CHU00000001', 'PER00000080');

INSERT INTO users (id, email, password, displayName, firstName, lastName, registrationDate) VALUES
('USR00000012', 'twofactor@b1.church', '$2a$10$qBWddIw2QMUlRrX9/6Cdz.nW.L5FqE45R1NTLF.V71LyhjY6I0lFu', 'Carol Clark', 'Carol', 'Clark', '2024-01-01 00:00:00');

INSERT INTO userChurches (id, userId, churchId, personId) VALUES
('UCH00000012', 'USR00000012', 'CHU00000001', 'PER00000081');

INSERT INTO churches (id, name, subDomain, address1, city, state, zip, country, latitude, longitude) VALUES
('CHU00000099', 'Lessons.church Free Curriculum', 'lessonschurch', '500 Curriculum Way', 'Springfield', 'IL', '62701', 'US', 39.7817, -89.6501);

INSERT INTO users (id, email, password, displayName, firstName, lastName, registrationDate) VALUES
('USR00000002', 'lessons-admin@demo.churchapps.org', '$2a$10$qBWddIw2QMUlRrX9/6Cdz.nW.L5FqE45R1NTLF.V71LyhjY6I0lFu', 'Lessons Admin', 'Lessons', 'Admin', '2024-01-01 00:00:00');

INSERT INTO userChurches (id, userId, churchId, personId) VALUES
('UCH00000002', 'USR00000002', 'CHU00000099', 'PER00000099');

INSERT INTO churches (id, name, subDomain, address1, city, state, zip, country, latitude, longitude) VALUES
('CHU00000002', 'Accra Community Church', 'accra', '12 Liberation Road', 'Accra', 'GA', 'GA-107', 'GH', 5.6037, -0.1870);

INSERT INTO userChurches (id, userId, churchId, personId) VALUES
('UCH00000004', 'USR00000001', 'CHU00000002', 'PER00000098');

UPDATE churches SET emailApprovedDate = datetime('now');
