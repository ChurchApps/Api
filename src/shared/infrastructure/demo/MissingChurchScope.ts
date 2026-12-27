// A church table was queried with no church selected. For a signed-in route that means the
// caller has no church token (401); anywhere else it is a bug in our code (500).
export class MissingChurchScope extends Error {
  constructor() {
    super("Demo SQLite tenant query requires an assigned church");
  }
}
