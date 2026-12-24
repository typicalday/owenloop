import type { JsonSchema } from '../../types.ts';

import operationV1Document from './operation.v1.schema.json' with { type: 'json' };
import operationsLockV1Document from './operations-lock.v1.schema.json' with { type: 'json' };
import operationsSnapshotV1Document from './operations-snapshot.v1.schema.json' with { type: 'json' };

// Local const aliases preserve valid `.d.ts` emit without re-exporting JSON import attributes.
export const OPERATION_V1_SCHEMA: JsonSchema = operationV1Document;
export const OPERATIONS_LOCK_V1_SCHEMA: JsonSchema = operationsLockV1Document;
export const OPERATIONS_SNAPSHOT_V1_SCHEMA: JsonSchema = operationsSnapshotV1Document;

export const OPERATIONS_SCHEMAS = {
  operation: OPERATION_V1_SCHEMA,
  lock: OPERATIONS_LOCK_V1_SCHEMA,
  snapshot: OPERATIONS_SNAPSHOT_V1_SCHEMA,
} as const satisfies Record<'operation' | 'lock' | 'snapshot', JsonSchema>;
