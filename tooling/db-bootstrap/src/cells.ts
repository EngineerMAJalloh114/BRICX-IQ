// Two cells and one directory for integration tests (P6-06d, ADR 0086,
// DW5; owner ruling: the harness lives in shared test support so P6-08's
// two-cell isolation proof reuses it without editing P6-06d's suites).
// - startTwoCells(): two Postgres 18 containers from compose.yml's image
//   with the real init folder, so each carries the real roles, its cell
//   database and a bricx_directory database. Cell af-south-1's
//   bricx_directory is THE directory both cells use; cell eu-west-1's is
//   never migrated or read.
// - url(role, database?) for each cell, directoryUrl(role) for the shared
//   directory: the example passwords of the bootstrap roles.
// Nothing is migrated here (@bricx/db depends on this package): callers
// run migrate() on each cell and migrateDirectory() + ensureDevCells() on
// the directory.
import {
  type BootstrappedPostgres,
  type Role,
  appDatabase,
  directoryDatabase,
  exampleValue,
  rolePasswordKeys,
  startPostgres,
} from "./stack.js";

export const CELL_A = "af-south-1";
export const CELL_B = "eu-west-1";

export interface TestCell {
  readonly id: typeof CELL_A | typeof CELL_B;
  readonly pg: BootstrappedPostgres;
  /** A connection URL for `role` on this cell's container (default: its cell database). */
  url(role: Role, database?: string): string;
}

export interface TwoCells {
  readonly a: TestCell;
  readonly b: TestCell;
  /** A connection URL for `role` on the one directory (cell A's container). */
  directoryUrl(role: Role): string;
  stop(): Promise<void>;
}

function cellOf(id: TestCell["id"], pg: BootstrappedPostgres): TestCell {
  return {
    id,
    pg,
    url: (role, database = appDatabase) =>
      `postgres://${role}:${exampleValue(rolePasswordKeys[role])}@${pg.container.getHost()}:${String(pg.container.getMappedPort(5432))}/${database}`,
  };
}

export async function startTwoCells(): Promise<TwoCells> {
  const [pgA, pgB] = await Promise.all([startPostgres(), startPostgres()]);
  const a = cellOf(CELL_A, pgA);
  const b = cellOf(CELL_B, pgB);
  return {
    a,
    b,
    directoryUrl: (role) => a.url(role, directoryDatabase),
    async stop() {
      await Promise.all([pgA.container.stop(), pgB.container.stop()]);
    },
  };
}
