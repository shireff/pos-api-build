/**
 * The work that has to happen once per Node process, before the first API request is
 * answered: warm the database connection, measure whether this build's schema is the
 * one in front of it, and start the workers that live in this process.
 *
 * Why here and not in the instrumentation hook, which is where it used to be.
 *
 * The instrumentation hook is compiled for the Edge runtime as well as for Node, and
 * its import graph is traced for both. Everything this file touches - the driver, the
 * provisioning package, the notification dispatcher, the projection worker - is
 * Node-only, so a boot that ran from the hook dragged all of it into a graph that has
 * to stay Edge-safe. That is what made `next dev` fail to build the backend at all,
 * and a backend that will not start in dev is a backend nobody can work on.
 *
 * So the hook now does nothing, and this runs from the first Node request that needs
 * the database (`getMongoDb`, in ./cloud-db). It is awaited there, once: the first
 * request pays for the warm connection and the readiness measure, and every request
 * after it finds the workers already subscribed.
 *
 * The race, stated plainly, because it is the thing to check if this is ever changed:
 * a request that never touches the database never starts the workers. That is not a
 * gap for trading - a sale, a refund, a shift close and a stock movement all write
 * before they publish, so each of them has already awaited this by the time it
 * publishes - but a health check that answers from memory alone could return before
 * the workers are up, and a process that only ever serves static assets would never
 * start them at all. If a worker ever has to be up without a database request to
 * trigger it, this is the file to move, and the answer is not to put it back in the
 * hook.
 */
import type { Db } from 'mongodb';
import type { SchemaReadinessState } from '../instrumentation';

let bootPromise: Promise<void> | null = null;

/**
 * Run the boot work once, and hand the same promise to every later caller.
 *
 * Never rejects: a database that is not reachable yet, or a worker that cannot
 * start, must not fail the request that happened to arrive first. Both are logged,
 * and the readiness state is left unmeasured so /api/health asks the database itself.
 */
export function ensureBooted(db: Db): Promise<void> {
  if (!bootPromise) bootPromise = runBoot(db);
  return bootPromise;
}

async function runBoot(db: Db): Promise<void> {
  try {
    const { checkSchemaReadiness } = await import(
      '@packages/infrastructure-desktop-provisioning/src/schema-readiness'
    );
    const { default: expectedSchemaJson } = await import(
      '@packages/infrastructure-desktop-provisioning/schema/expected-schema.json'
    );
    const readiness = await checkSchemaReadiness(db, {
      expected: expectedSchemaJson as never,
    });
    (globalThis as unknown as { __srosSchemaReadiness?: SchemaReadinessState }).__srosSchemaReadiness =
      readiness;
    if (!readiness.ready) {
      // Loud, but not fatal. A server that refuses to start cannot tell the
      // shopkeeper anything: the screen is blank and the reason is in a log nobody
      // reads. /api/health answers 503 with the reason and the pending migrations,
      // and the desktop's write guard refuses each operation with the bilingual
      // message, which is where the shop actually feels it.
      console.error(`[boot] SCHEMA NOT READY: ${readiness.message}`);
      console.error(`[boot] ${readiness.pendingMigrations.length} migration(s) pending for this build.`);
    }
  } catch (error) {
    console.error('[boot] failed to measure schema readiness:', error);
  }

  // The workers subscribe to the event bus, so they are started here, once per
  // process. Outside the try above on purpose: a schema that is not ready yet must
  // not stop the dispatcher from being subscribed, and a worker that cannot start
  // must not stop the app serving.
  try {
    const { startInProcessWorkers } = await import('./in-process-workers');
    startInProcessWorkers();
  } catch (error) {
    console.error('[boot] failed to start in-process workers:', error);
  }
}

/** Test seam: forget that boot ran. */
export function resetBootForTests(): void {
  bootPromise = null;
}
