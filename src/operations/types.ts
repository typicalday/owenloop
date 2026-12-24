import type { FieldManifest, OptionalKeys, RequiredKeys } from '../crypto/records.ts';

export type { FieldManifest, OptionalKeys, RequiredKeys };

export const OPERATIONS_API_VERSION = 'operations/v1' as const;
export type OperationsApiVersion = typeof OPERATIONS_API_VERSION;

export const PROJECT_KEY_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const PACKAGE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const OPERATIONS_IDENTIFIER_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export type ProjectKey = string & { readonly __operationsProjectKey: true };
export type ResourceId = string & { readonly __operationsResourceId: true };
export type BindingId = string & { readonly __operationsBindingId: true };
export type RoutingScopeId = string & { readonly __operationsRoutingScopeId: true };
export type PackageName = string & { readonly __operationsPackageName: true };

export type PortableScalar = string | number | boolean;

export type OperationsErrorCode =
  | 'YAML_ERROR'
  | 'SCHEMA_ERROR'
  | 'UNKNOWN_FIELD'
  | 'UNSAFE_FIELD'
  | 'SECRET_DETECTED'
  | 'ABSOLUTE_PATH'
  | 'FORBIDDEN_PATH'
  | 'PATH_ESCAPE'
  | 'SYMLINK_REFUSED'
  | 'COLLISION'
  | 'CYCLE_DETECTED'
  | 'INHERITANCE_VIOLATION'
  | 'VERSION_CONFLICT'
  | 'MISSING_REFERENCE'
  | 'CROSS_PROJECT_EXPANSION'
  | 'STALE_LOCK';

export interface OperationsErrorDetails {
  readonly source?: string;
  readonly fieldPath?: readonly string[];
}

export class OperationsError extends Error {
  readonly code: OperationsErrorCode;
  readonly source?: string;
  readonly fieldPath?: readonly string[];

  constructor(code: OperationsErrorCode, message: string, details?: OperationsErrorDetails) {
    super(message);
    this.name = 'OperationsError';
    this.code = code;
    if (details?.source !== undefined) this.source = details.source;
    if (details?.fieldPath !== undefined) this.fieldPath = [...details.fieldPath];
  }
}

export interface OrganizationLimits {
  readonly maxConcurrency: number;
  readonly maxPackageDepth?: number;
  readonly maxResourcesPerProject?: number;
  readonly maxBindingsPerProject?: number;
}

export const ORGANIZATION_LIMITS_FIELDS = {
  maxConcurrency: 'required',
  maxPackageDepth: 'optional',
  maxResourcesPerProject: 'optional',
  maxBindingsPerProject: 'optional',
} as const satisfies FieldManifest<OrganizationLimits>;

export interface ProjectLimitsOverride {
  readonly maxConcurrency?: number;
  readonly maxPackageDepth?: number;
  readonly maxResourcesPerProject?: number;
  readonly maxBindingsPerProject?: number;
}

export const PROJECT_LIMITS_OVERRIDE_FIELDS = {
  maxConcurrency: 'optional',
  maxPackageDepth: 'optional',
  maxResourcesPerProject: 'optional',
  maxBindingsPerProject: 'optional',
} as const satisfies FieldManifest<ProjectLimitsOverride>;

export interface OrganizationConfigV1 {
  readonly limits: OrganizationLimits;
}

export const ORGANIZATION_CONFIG_FIELDS = {
  limits: 'required',
} as const satisfies FieldManifest<OrganizationConfigV1>;

export interface PackageDeclarationV1 {
  readonly version: string;
  readonly sha256: string;
  readonly relPath: string;
  readonly dependsOn: readonly string[];
}

export const PACKAGE_DECLARATION_FIELDS = {
  version: 'required',
  sha256: 'required',
  relPath: 'required',
  dependsOn: 'required',
} as const satisfies FieldManifest<PackageDeclarationV1>;

export interface PackageExportV1 {
  readonly kind: string;
  readonly description?: string;
  readonly defaults?: Readonly<Record<string, PortableScalar>>;
}

export const PACKAGE_EXPORT_FIELDS = {
  kind: 'required',
  description: 'optional',
  defaults: 'optional',
} as const satisfies FieldManifest<PackageExportV1>;

export interface PackageDescriptorV1 {
  readonly apiVersion: OperationsApiVersion;
  readonly name: string;
  readonly version: string;
  readonly exports: Readonly<Record<string, PackageExportV1>>;
  readonly dependsOn?: Readonly<Record<string, string>>;
}

export const PACKAGE_DESCRIPTOR_FIELDS = {
  apiVersion: 'required',
  name: 'required',
  version: 'required',
  exports: 'required',
  dependsOn: 'optional',
} as const satisfies FieldManifest<PackageDescriptorV1>;

export interface Resource {
  readonly id: ResourceId;
  readonly kind: string;
  readonly relPath?: string;
  readonly spec: Readonly<Record<string, PortableScalar>>;
}

export const RESOURCE_FIELDS = {
  id: 'required',
  kind: 'required',
  relPath: 'optional',
  spec: 'required',
} as const satisfies FieldManifest<Resource>;

export interface Binding {
  readonly id: BindingId;
  readonly resourceId: ResourceId;
  readonly packageRef: PackageName;
  readonly exportName: string;
  readonly routingScopeId: RoutingScopeId;
}

export const BINDING_FIELDS = {
  id: 'required',
  resourceId: 'required',
  packageRef: 'required',
  exportName: 'required',
  routingScopeId: 'required',
} as const satisfies FieldManifest<Binding>;

export interface RoutingScope {
  readonly id: RoutingScopeId;
  readonly partition: string;
  readonly isolation: 'project';
}

export const ROUTING_SCOPE_FIELDS = {
  id: 'required',
  partition: 'required',
  isolation: 'required',
} as const satisfies FieldManifest<RoutingScope>;

export interface ProjectConfigV1 {
  readonly limits?: ProjectLimitsOverride;
  readonly resources: readonly Resource[];
  readonly bindings: readonly Binding[];
  readonly routingScopes: readonly RoutingScope[];
}

export const PROJECT_CONFIG_FIELDS = {
  limits: 'optional',
  resources: 'required',
  bindings: 'required',
  routingScopes: 'required',
} as const satisfies FieldManifest<ProjectConfigV1>;

export interface OperationDescriptorV1 {
  readonly apiVersion: OperationsApiVersion;
  readonly organization: OrganizationConfigV1;
  readonly packages: Readonly<Record<string, PackageDeclarationV1>>;
  readonly projects: Readonly<Record<string, ProjectConfigV1>>;
}

export const OPERATION_DESCRIPTOR_FIELDS = {
  apiVersion: 'required',
  organization: 'required',
  packages: 'required',
  projects: 'required',
} as const satisfies FieldManifest<OperationDescriptorV1>;

export interface LockedPackageV1 {
  readonly version: string;
  readonly digest: string;
  readonly deps: readonly string[];
}

export const LOCKED_PACKAGE_FIELDS = {
  version: 'required',
  digest: 'required',
  deps: 'required',
} as const satisfies FieldManifest<LockedPackageV1>;

export interface OperationsLockV1 {
  readonly apiVersion: OperationsApiVersion;
  readonly sources: Readonly<Record<string, string>>;
  readonly packages: Readonly<Record<string, LockedPackageV1>>;
  readonly snapshotDigest: string;
}

export const OPERATIONS_LOCK_FIELDS = {
  apiVersion: 'required',
  sources: 'required',
  packages: 'required',
  snapshotDigest: 'required',
} as const satisfies FieldManifest<OperationsLockV1>;

export type ProvenanceLayer = 'organization' | 'package' | 'project';
export type ProvenanceRule = 'declared' | 'inherited' | 'overridden';

/**
 * `fieldPath` uses segment arrays rather than leading-slash JSON Pointers so
 * uniform POSIX absolute-path scanning applies to the whole snapshot without exemptions.
 */
export interface FieldProvenanceEntry {
  readonly fieldPath: readonly string[];
  readonly layer: ProvenanceLayer;
  readonly source: string;
  readonly sourceDigest: string;
  readonly yamlPath: string;
  readonly rule: ProvenanceRule;
  readonly overridden: boolean;
}

export const FIELD_PROVENANCE_ENTRY_FIELDS = {
  fieldPath: 'required',
  layer: 'required',
  source: 'required',
  sourceDigest: 'required',
  yamlPath: 'required',
  rule: 'required',
  overridden: 'required',
} as const satisfies FieldManifest<FieldProvenanceEntry>;

export interface ResolvedPackageV1 {
  readonly name: PackageName;
  readonly version: string;
  readonly digest: string;
  readonly relPath: string;
  readonly dependsOn: readonly PackageName[];
  readonly exports: Readonly<Record<string, PackageExportV1>>;
}

export const RESOLVED_PACKAGE_FIELDS = {
  name: 'required',
  version: 'required',
  digest: 'required',
  relPath: 'required',
  dependsOn: 'required',
  exports: 'required',
} as const satisfies FieldManifest<ResolvedPackageV1>;

export interface ResolvedProjectV1 {
  readonly limits: OrganizationLimits;
  readonly resources: readonly Resource[];
  readonly bindings: readonly Binding[];
  readonly routingScopes: readonly RoutingScope[];
}

export const RESOLVED_PROJECT_FIELDS = {
  limits: 'required',
  resources: 'required',
  bindings: 'required',
  routingScopes: 'required',
} as const satisfies FieldManifest<ResolvedProjectV1>;

export interface OperationsSnapshotV1 {
  readonly apiVersion: OperationsApiVersion;
  readonly organization: OrganizationConfigV1;
  readonly packages: Readonly<Record<string, ResolvedPackageV1>>;
  readonly projects: Readonly<Record<string, ResolvedProjectV1>>;
  readonly provenance: readonly FieldProvenanceEntry[];
}

export const OPERATIONS_SNAPSHOT_FIELDS = {
  apiVersion: 'required',
  organization: 'required',
  packages: 'required',
  projects: 'required',
  provenance: 'required',
} as const satisfies FieldManifest<OperationsSnapshotV1>;

export interface ResolveOperationsOptions {
  readonly entryRelPath?: string;
  readonly lockBytes?: Uint8Array;
}

export interface ResolveOperationsResult {
  readonly snapshot: OperationsSnapshotV1;
  readonly snapshotBytes: Uint8Array;
  readonly snapshotDigest: string;
  readonly lock: OperationsLockV1;
  readonly lockBytes: Uint8Array;
  readonly lockDigest: string;
}

export interface OperationsFsOptions {
  readonly lockRelPath?: string;
}

export interface ValidateOperationsResult {
  readonly valid: true;
  readonly apiVersion: OperationsApiVersion;
  readonly snapshotDigest: string;
  readonly lockDigest: string;
  readonly sources: Readonly<Record<string, string>>;
}

export interface PreviewOperationsResult {
  readonly apiVersion: OperationsApiVersion;
  readonly snapshotDigest: string;
  readonly lockDigest: string;
  readonly snapshot: OperationsSnapshotV1;
  readonly lock: OperationsLockV1;
  readonly snapshotBytes: Uint8Array;
  readonly lockBytes: Uint8Array;
}
