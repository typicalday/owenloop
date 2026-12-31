import { createRequire } from 'node:module';
import { CALLS_INPUT_PROJECTION_FEATURE, defUsesCallsInputProjection } from '../calls-inputs.ts';
import { packageVersion } from '../package-version.ts';
import type { WorkflowDef } from '../types.ts';
import { BundleError } from './types.ts';
import type { BundleManifest, BundleRuntimeRequirements } from './types.ts';

interface SemverApi {
  SemVer: new (version: string) => { version: string; build: string[] };
  gte(version: string, minimum: string): boolean;
}

const semver = createRequire(import.meta.url)('semver') as SemverApi;

/** Runtime features implemented by this Owenloop release. */
export const SUPPORTED_RUNTIME_FEATURES = Object.freeze([
  'exact-workflow-selector.v1',
  'harness-policy-enforcement.v1',
  'native-judge-policy-inheritance.v1',
  // A def may write `x.harness.permissionMode` as one of the three neutral
  // values (`ask`, `auto-safe`, `full-access`) and every adapter translates it
  // into the vendor mode with the same meaning, or refuses it at preflight.
  // A def that uses one MUST require this id: on a CLI that predates it, every
  // adapter refuses the neutral value as out-of-vocabulary, so the step fails
  // closed — correct, but with a message about a bad permission mode rather
  // than about an old runtime. Requiring the id moves the diagnosis to the
  // bundle check, before any order is offered.
  'neutral-approval-modes.v1',
  // A command step may return its payload by writing JSON to the path in
  // `$OWENLOOP_PAYLOAD_FILE` instead of printing an `##owenloop:payload##` line
  // on stdout, which lifts the result ceiling from the 64 KiB stdout marker to
  // the hub's artifact cap. A def whose command writes that file MUST require
  // this id, because a CLI that predates it fails in the worst available way:
  // it leaves the variable unset, and the natural defensive spelling
  // `> "${OWENLOOP_PAYLOAD_FILE:-/dev/null}"` then EXITS ZERO having written the
  // payload to /dev/null. There is no error anywhere — the step submits a
  // receipt with no payload, and the first sign of trouble is a downstream
  // `from: payload.value` bind failing at the hub, one step away from the cause.
  // Requiring the id moves the diagnosis to the bundle check, before any order
  // is offered.
  'command-payload-file.v1',
  // A `calls:` or `callsInterface:` step may wire a child input with the closed
  // `{ from, path }` field-projection form instead of a bare parent artifact stem.
  // Bundles using calls input projection MUST require this id so older runtimes
  // fail closed at bundle admission with a clear runtime-feature diagnostic.
  CALLS_INPUT_PROJECTION_FEATURE,
] as const);

export interface RuntimeCompatibilityEnvironment {
  /** The running Owenloop package version. `0.0.0` is the unavailable-version sentinel. */
  version: string;
  /** Runtime feature identifiers implemented by the running Owenloop process. */
  features: ReadonlySet<string>;
}

export interface RuntimeCompatibilityResult {
  compatible: boolean;
  runningVersion: string;
  versionSatisfied: boolean;
  unsupportedFeatures: string[];
  diagnostics: string[];
}

/** True only for one canonical strict SemVer value, with no prefix, range, or whitespace. */
export function isCanonicalSemver(value: string): boolean {
  try {
    const parsed = new semver.SemVer(value);
    const canonical = parsed.build.length === 0
      ? parsed.version
      : `${parsed.version}+${parsed.build.join('.')}`;
    return canonical === value;
  } catch {
    return false;
  }
}

/**
 * Evaluate already-validated requirements against an injected runtime. Version
 * and feature requirements use AND semantics: every declared condition must
 * be satisfied.
 */
export function evaluateRuntimeCompatibility(
  requirements: BundleRuntimeRequirements,
  environment: RuntimeCompatibilityEnvironment,
): RuntimeCompatibilityResult {
  const diagnostics: string[] = [];
  let versionSatisfied = true;

  if (requirements.minVersion !== undefined) {
    if (environment.version === '0.0.0' || !isCanonicalSemver(environment.version)) {
      versionSatisfied = false;
      diagnostics.push(
				`bundle requires Owenloop >= ${requirements.minVersion}, but the running package version is unavailable (${environment.version}); install or upgrade Owenloop and retry`,
      );
    } else if (!semver.gte(environment.version, requirements.minVersion)) {
      versionSatisfied = false;
      diagnostics.push(
				`bundle requires Owenloop >= ${requirements.minVersion}, but the running version is ${environment.version}; install or upgrade Owenloop and retry`,
      );
    }
  }

  const unsupportedFeatures = (requirements.features ?? [])
    .filter((feature) => !environment.features.has(feature))
    .sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  if (unsupportedFeatures.length > 0) {
    diagnostics.push(
      `bundle requires unsupported Owenloop runtime feature${unsupportedFeatures.length === 1 ? '' : 's'}: ${unsupportedFeatures.join(', ')}; install or upgrade Owenloop and retry`,
    );
  }

  return {
    compatible: versionSatisfied && unsupportedFeatures.length === 0,
    runningVersion: environment.version,
    versionSatisfied,
    unsupportedFeatures,
    diagnostics,
  };
}

/** Evaluate requirements against the production package version and advertised features. */
export function assertCurrentRuntimeCompatible(requirements: BundleRuntimeRequirements): void {
  const result = evaluateRuntimeCompatibility(requirements, {
    version: packageVersion(),
    features: new Set<string>(SUPPORTED_RUNTIME_FEATURES),
  });
  if (!result.compatible) {
    throw new BundleError(
      'RUNTIME_INCOMPATIBLE',
      `bundle.yaml.runtime: incompatible with this Owenloop runtime: ${result.diagnostics.join('; ')}`,
    );
  }
}

/**
 * Enforce that every workflow definition in a bundle declares required runtime
 * features in `bundle.yaml` `runtime.features`. Shared across `packBundle`,
 * `validateWorkflowsBytes` (`inspectBundle`/`unpackBundle`), and CAS loaders.
 */
export function assertBundleRuntimeFeaturesForDefs(
  manifest: BundleManifest,
  defs: Iterable<{ readonly path: string; readonly def: Pick<WorkflowDef, 'name' | 'steps'> }>,
): void {
  const declared = new Set<string>(manifest.runtime?.features ?? []);
  for (const { path, def } of defs) {
    if (defUsesCallsInputProjection(def) && !declared.has(CALLS_INPUT_PROJECTION_FEATURE)) {
      throw new BundleError(
        'WORKFLOW_ERROR',
        `${path}: workflow '${def.name}' uses calls input projection ({from, path}) and requires bundle.yaml runtime.features to include '${CALLS_INPUT_PROJECTION_FEATURE}'`,
        path,
      );
    }
  }
}
