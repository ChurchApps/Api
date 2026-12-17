// Only objects written by the Lambda packager are candidates for pruning.
// Other deployment records, especially storage/worker-commit.txt, have an
// independent lifetime even when they share the stage's CloudFormation prefix.
export function staleArtifacts(keys, prefix, keepReleases, keepKeys) {
  return keys.filter(key => {
    if (!key.startsWith(prefix) || keepKeys.has(key)) return false;
    const relative = key.slice(prefix.length);
    const release = /^releases\/([^/]+)\/release\.json$/.exec(relative);
    if (release) return !keepReleases.has(release[1]);
    return /^(?:(?:api|dependencies)-[a-f0-9]{64}\.zip|templates\/[a-f0-9]{64}\.json)$/.test(relative);
  });
}
