-- Synthetic catalog metadata for the disposable moderation and song-search tests.
-- The tests review package status and keys without downloading any media.
INSERT INTO authors (id, name) VALUES ('AUT00000001', 'Fixture Writer');
INSERT INTO assets (id, assetType, name, status, language, license, createdAt, publishedAt)
VALUES ('AST00000001', 'song', 'Morning at the Test Chapel', 'published', 'en', 'WC', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
INSERT INTO songs (assetId, authorId, songKey, hasChords, chordPro, scoreSource, confidence, publishedKeys)
VALUES ('AST00000001', 'AUT00000001', 'C', 1, '[C]Morning at the [G]chapel', 'master', 'score', '["C"]');
INSERT INTO assetFiles (id, assetId, name) VALUES
  ('AFL00000001', 'AST00000001', 'score.musicxml'),
  ('AFL00000002', 'AST00000001', 'slides.json');
