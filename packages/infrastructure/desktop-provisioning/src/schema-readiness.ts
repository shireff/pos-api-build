import type { Db } from 'mongodb';
import { MIGRATION_ORDER } from '@packages/infrastructure-mongodb/src/migration-registry';
import { ProvisioningError } from './errors';
import {
  compareSchema,
  readActualSchema,
  type ExpectedSchema,
  type SchemaComparison,
} from './schema-manifest';

export interface SchemaReadiness {
  /** True only when the database can serve trading traffic for this build. */
  readonly ready: boolean;
  /** Registered migrations that have not been applied to this database. */
  readonly pendingMigrations: string[];
  /** Migrations recorded in the database that this build does not know about. */
  readonly unknownMigrations: string[];
  readonly schema: SchemaComparison;
  /** One message for a log line or a screen. */
  readonly message: string;
}

export interface SchemaReadinessOptions {
  /**
   * The manifest this build ships. Required, and passed in rather than read here:
   * reading it needs fs, and this module is imported by the backend's boot hook,
   * which is compiled for a runtime that has no Node built-ins.
   */
  readonly expected: ExpectedSchema;
  readonly registeredMigrations?: readonly string[];
}

/**
 * Is this database ready to serve the build that is running?
 *
 * A backend that serves trading traffic against a database missing migrations is
 * the failure this exists to stop: the till takes a sale, the write fails on a
 * collection or an index the build assumes, and the shopkeeper sees an error with
 * no way to know the database was simply behind. Readiness means every migration
 * this build knows has been applied AND the collections and indexes it expects are
 * actually there.
 *
 * Read-only: it never migrates, repairs or writes anything.
 */
export async function checkSchemaReadiness(
  db: Db,
  options: SchemaReadinessOptions,
): Promise<SchemaReadiness> {
  const expected = options.expected;
  const registered = options.registeredMigrations ?? MIGRATION_ORDER.map((entry) => entry.name);

  const ledgerExists = (await db.listCollections({ name: '_migrations' }).toArray()).length > 0;
  const applied = ledgerExists
    ? (await db.collection<{ name: string }>('_migrations').find({}).toArray()).map(
        (entry) => entry.name,
      )
    : [];

  const appliedSet = new Set(applied);
  const registeredSet = new Set(registered);
  const pendingMigrations = registered.filter((name) => !appliedSet.has(name));
  const unknownMigrations = applied.filter((name) => !registeredSet.has(name));

  const schema = compareSchema(expected, await readActualSchema(db));
  const ready = pendingMigrations.length === 0 && schema.ok;

  return {
    ready,
    pendingMigrations,
    unknownMigrations,
    schema,
    message: describe({ ready, pendingMigrations, unknownMigrations, schema }),
  };
}

/** How many names a sentence carries before it says "and N more". */
const MAX_NAMED = 3;

function nameUpToThree(items: readonly string[]): { named: string[]; rest: number } {
  return { named: items.slice(0, MAX_NAMED), rest: Math.max(0, items.length - MAX_NAMED) };
}

function describe(readiness: {
  ready: boolean;
  pendingMigrations: string[];
  unknownMigrations: string[];
  schema: SchemaComparison;
}): string {
  if (readiness.ready) {
    return 'The database schema matches this build.';
  }
  const parts: string[] = [];
  if (readiness.pendingMigrations.length > 0) {
    parts.push(
      `${readiness.pendingMigrations.length} migration(s) not applied: ${readiness.pendingMigrations.join(', ')}`,
    );
  }
  // Name what is missing rather than counting it: "1 collection(s) missing" tells
  // the person who has to fix it nothing they can act on.
  const collections = readiness.schema.missingCollections;
  if (collections.length > 0) {
    const { named, rest } = nameUpToThree(collections);
    const more = rest > 0 ? ` and ${rest} more` : '';
    parts.push(
      collections.length === 1
        ? `a required table is missing: ${named[0]}`
        : `required tables are missing: ${named.join(', ')}${more}`,
    );
  }
  const indexes = readiness.schema.missingIndexes.map((entry) => `${entry.collection}.${entry.index}`);
  if (indexes.length > 0) {
    const { named, rest } = nameUpToThree(indexes);
    const more = rest > 0 ? ` and ${rest} more` : '';
    parts.push(
      indexes.length === 1
        ? `a required index is missing: ${named[0]}`
        : `required indexes are missing: ${named.join(', ')}${more}`,
    );
  }
  if (readiness.unknownMigrations.length > 0) {
    parts.push(
      `the database has migrations this build does not know (${readiness.unknownMigrations.join(', ')}), so the build is older than the data`,
    );
  }
  return `The database is not ready for this build: ${parts.join('; ')}.`;
}

/**
 * Throws unless the database can serve this build.
 *
 * Callers use it before serving trading or provisioning traffic, so an
 * out-of-date database fails loudly at startup instead of failing one sale at a
 * time.
 */
export async function assertSchemaReadyForTrading(
  db: Db,
  options: SchemaReadinessOptions,
): Promise<SchemaReadiness> {
  const readiness = await checkSchemaReadiness(db, options);
  if (!readiness.ready) {
    throw new SchemaNotReadyError(readiness);
  }
  return readiness;
}

/**
 * What to tell the person at the till when the schema blocks an operation.
 *
 * The text lives here, in both languages, because this package cannot add keys to
 * the app's i18n dictionaries (another lane owns them). The caller shows the
 * message for the active locale and keeps `code` for logging and support.
 */
export interface BlockedOperationMessage {
  readonly code: 'SCHEMA_NOT_READY';
  readonly en: string;
  readonly ar: string;
  readonly readiness: SchemaReadiness;
}

export function blockedOperationMessage(
  readiness: SchemaReadiness,
): BlockedOperationMessage | undefined {
  if (readiness.ready) return undefined;

  const pending = readiness.pendingMigrations.length;
  const collections = readiness.schema.missingCollections;
  const indexes = readiness.schema.missingIndexes.map((entry) => `${entry.collection}.${entry.index}`);

  // The two causes are named separately and never added into one number: a shop
  // whose database is missing a collection has nothing to "migrate", and telling
  // it that it needs zero updates would be worse than saying nothing.
  const en: string[] = [];
  const ar: string[] = [];
  if (pending > 0) {
    en.push(`${pending} database update${pending === 1 ? '' : 's'}`);
    ar.push(`${pending} تحديث لقاعدة البيانات`);
  }
  if (collections.length > 0) {
    // Name them: a shopkeeper who is told which table is gone can tell the person
    // on the phone; a bare count sends them back to "it does not work".
    const { named, rest } = nameUpToThree(collections);
    const moreEn = rest > 0 ? ` and ${rest} more` : '';
    const moreAr = rest > 0 ? ` و${rest} أخرى` : '';
    en.push(
      collections.length === 1
        ? `a required table (${named[0]})`
        : `required tables (${named.join(', ')}${moreEn})`,
    );
    ar.push(
      collections.length === 1
        ? `جدول مطلوب (${named[0]})`
        : `جداول مطلوبة (${named.join('، ')}${moreAr})`,
    );
  }
  if (indexes.length > 0) {
    const { named, rest } = nameUpToThree(indexes);
    const moreEn = rest > 0 ? ` and ${rest} more` : '';
    const moreAr = rest > 0 ? ` و${rest} أخرى` : '';
    en.push(
      indexes.length === 1
        ? `a required index (${named[0]})`
        : `required indexes (${named.join(', ')}${moreEn})`,
    );
    ar.push(
      indexes.length === 1
        ? `فهرس مطلوب (${named[0]})`
        : `فهارس مطلوبة (${named.join('، ')}${moreAr})`,
    );
  }
  if (en.length === 0) {
    // A blocked database always has one of the three; if a future check adds a
    // fourth reason, say the schema is incompatible rather than claim zero.
    en.push('an incompatible schema');
    ar.push('بنية قاعدة بيانات غير متوافقة');
  }

  const enList = en.join(' and ');
  const arList = ar.join(' و');
  return {
    code: 'SCHEMA_NOT_READY',
    en: `This till cannot trade yet: its database is missing ${enList}. No sale was recorded and nothing was lost. Ask your installer to run the update, then try again.`,
    ar: `لا يمكن البيع على هذا الجهاز الآن: قاعدة البيانات ينقصها ${arList}. لم تُسجَّل أي عملية بيع ولم يُفقد أي شيء. اطلب من المسؤول تشغيل التحديث ثم حاول مرة أخرى.`,
    readiness,
  };
}

/** A database that answers but is behind the build. Never used for connectivity. */
export class SchemaNotReadyError extends ProvisioningError {
  public readonly readiness: SchemaReadiness;
  public readonly blocked: BlockedOperationMessage;

  public constructor(readiness: SchemaReadiness) {
    super('SCHEMA_NOT_READY', readiness.message);
    this.name = 'SchemaNotReadyError';
    this.readiness = readiness;
    this.blocked = blockedOperationMessage(readiness) as BlockedOperationMessage;
  }
}
