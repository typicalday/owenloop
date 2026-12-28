/** Checked-in JSON Schemas for the launch wire contracts. */

import type { JsonSchema } from '../types.ts';
import {
  PAYLOAD_TYPE_ATTESTATION,
  PAYLOAD_TYPE_ENROLLMENT_GRANT,
  PAYLOAD_TYPE_ORIGIN,
  PAYLOAD_TYPE_POLICY_FLOOR,
  PAYLOAD_TYPE_PUBLICATION,
  PAYLOAD_TYPE_REVOCATION,
  PAYLOAD_TYPE_SUBMISSION,
} from '../crypto/dsse.ts';
import type { DsseRecordPayloadType } from '../crypto/dsse.ts';

import attestationDocument from './attestation.v1.schema.json' with { type: 'json' };
import enrollmentGrantDocument from './enrollment-grant.v1.schema.json' with { type: 'json' };
import orderDocument from './order.v1.schema.json' with { type: 'json' };
import policyFloorDocument from './policy-floor.v1.schema.json' with { type: 'json' };
import originDocument from './origin.v1.schema.json' with { type: 'json' };
import publicationDocument from './publication.v1.schema.json' with { type: 'json' };
import revocationDocument from './revocation.v1.schema.json' with { type: 'json' };
import submissionDocument from './submission.v1.schema.json' with { type: 'json' };

// Export local aliases so emitted declarations describe the schema values
// without re-exporting JSON imports whose attributes are lost during emit.
export const attestationSchema = attestationDocument;
export const enrollmentGrantSchema = enrollmentGrantDocument;
export const orderSchema = orderDocument;
export const policyFloorSchema = policyFloorDocument;
export const originSchema = originDocument;
export const publicationSchema = publicationDocument;
export const revocationSchema = revocationDocument;
export const submissionSchema = submissionDocument;

/** Schemas by the stable contract name used in source and documentation. */
export const WIRE_SCHEMAS = {
  enrollmentGrant: enrollmentGrantSchema,
  revocation: revocationSchema,
  submission: submissionSchema,
  policyFloor: policyFloorSchema,
  origin: originSchema,
  publication: publicationSchema,
  attestation: attestationSchema,
  order: orderSchema,
} as const;

/** The seven bound DSSE record schemas defined by this package. */
export const RECORD_SCHEMAS = {
  [PAYLOAD_TYPE_ENROLLMENT_GRANT]: enrollmentGrantSchema,
  [PAYLOAD_TYPE_REVOCATION]: revocationSchema,
  [PAYLOAD_TYPE_SUBMISSION]: submissionSchema,
  [PAYLOAD_TYPE_POLICY_FLOOR]: policyFloorSchema,
  [PAYLOAD_TYPE_ORIGIN]: originSchema,
  [PAYLOAD_TYPE_PUBLICATION]: publicationSchema,
  [PAYLOAD_TYPE_ATTESTATION]: attestationSchema,
} as const satisfies Record<DsseRecordPayloadType, JsonSchema>;

/** Alias for the bound schemas indexed by their DSSE payload type. */
export const SCHEMA_BY_PAYLOAD_TYPE = RECORD_SCHEMAS;
