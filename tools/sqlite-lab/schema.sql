-- Attendance at abee8c3d. The exporter binds the single allowed church ID separately.
CREATE TABLE owner (churchId TEXT PRIMARY KEY, singleton INTEGER UNIQUE DEFAULT 1 CHECK(singleton=1)) STRICT;
CREATE TABLE campuses (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, name TEXT, address1 TEXT, address2 TEXT, city TEXT, state TEXT, zip TEXT, removed INTEGER) STRICT;
CREATE TABLE services (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, campusId TEXT, name TEXT, removed INTEGER) STRICT;
CREATE TABLE serviceTimes (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, serviceId TEXT REFERENCES services, name TEXT, removed INTEGER, dayOfWeek INTEGER, startTime TEXT, endTime TEXT, checkinOpenMinutes INTEGER, checkinCloseMinutes INTEGER) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, groupId TEXT, serviceTimeId TEXT REFERENCES serviceTimes, sessionDate TEXT, notes TEXT) STRICT;
CREATE TABLE visits (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, personId TEXT, serviceId TEXT REFERENCES services, groupId TEXT, visitDate TEXT, checkinTime TEXT, addedBy TEXT, securityCode TEXT, checkoutTime TEXT, checkedOutBy TEXT, checkedOutById TEXT, checkinType TEXT, checkedInById TEXT) STRICT;
CREATE TABLE visitSessions (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, visitId TEXT NOT NULL REFERENCES visits, sessionId TEXT NOT NULL REFERENCES sessions) STRICT;
CREATE TABLE groupServiceTimes (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, groupId TEXT, serviceTimeId TEXT REFERENCES serviceTimes) STRICT;
CREATE TABLE settings (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, keyName TEXT, value TEXT) STRICT;
CREATE TABLE labelTemplates (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, name TEXT, labelType TEXT, width TEXT, height TEXT, isDefault INTEGER, content TEXT, createdDate TEXT, modifiedDate TEXT) STRICT;
CREATE TABLE headcounts (id TEXT PRIMARY KEY, churchId TEXT NOT NULL REFERENCES owner, campusId TEXT, serviceId TEXT REFERENCES services, serviceTimeId TEXT REFERENCES serviceTimes, groupId TEXT, headcountDate TEXT, value INTEGER, enteredBy TEXT) STRICT;
CREATE INDEX visit_person ON visits(personId,visitDate);
CREATE INDEX visit_date ON visits(visitDate,serviceId);
CREATE INDEX visit_code ON visits(visitDate,securityCode);
CREATE INDEX session_date ON sessions(sessionDate,groupId,serviceTimeId);
CREATE INDEX by_visit ON visitSessions(visitId);
CREATE INDEX by_session ON visitSessions(sessionId);
CREATE INDEX by_time ON groupServiceTimes(serviceTimeId);
