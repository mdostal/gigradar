// Loaded only by the test harnesses. The store and migration fixtures both
// use createRequire, which bypasses Vitest's ESM mocks. Configure each new
// connection before schema writes, without changing production DB code.
const sqlite = require("node:sqlite");
const { syncBuiltinESMExports } = require("node:module");

sqlite.DatabaseSync = class TestDatabaseSync extends sqlite.DatabaseSync {
  constructor(file, options = {}) {
    super(file, options);
    if (file !== ":memory:" && !options?.readOnly && options?.open !== false) {
      this.exec("PRAGMA synchronous = OFF");
    }
  }
};
syncBuiltinESMExports();
