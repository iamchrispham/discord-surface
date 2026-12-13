import {
  CANONICAL_OPERATIONS,
  CanonicalOperation,
  CANONICAL_RUN_STATUSES,
  CanonicalRunStatus,
  CANONICAL_ERROR_CODES,
  CanonicalErrorCode,
  CANONICAL_PATH_KEYS,
  CanonicalPathKey,
  CanonicalPaths,
  CanonicalReplayRecipe,
  CanonicalRoute,
  CanonicalRouteOptions,
  CanonicalMenuItem,
  CanonicalMenu,
  CanonicalRegisterInput,
  CanonicalSettleInput,
  CanonicalReadInput,
  CanonicalCliPayload,
  CanonicalProcessError,
  CanonicalOperationResult,
  CanonicalRouteError,
  CanonicalOperationInput,
  ProcessExecution,
  ResolverPayload
} from './decision-canonical/contracts';
export {
  CANONICAL_OPERATIONS,
  CanonicalOperation,
  CANONICAL_RUN_STATUSES,
  CanonicalRunStatus,
  CANONICAL_ERROR_CODES,
  CanonicalErrorCode,
  CanonicalPaths,
  CanonicalReplayRecipe,
  CanonicalRoute,
  CanonicalRouteOptions,
  CanonicalMenuItem,
  CanonicalMenu,
  CanonicalRegisterInput,
  CanonicalSettleInput,
  CanonicalReadInput,
  CanonicalCliPayload,
  CanonicalProcessError,
  CanonicalOperationResult,
  CanonicalRouteError
} from './decision-canonical/contracts';
import { executeFile, processFailureReason } from './decision-canonical/process';
import { MODULE_LOADER_SCRIPT, moduleChangedError, moduleLoadError } from './decision-canonical/module-loader';
import * as os from 'node:os';
import * as path from 'node:path';

const RESOLVER_SENTINEL = 'resolve-canonical-paths';
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const selectedModules = new WeakMap<CanonicalRoute, string>();

function defaultCanonicalCli(environment: NodeJS.ProcessEnv): string {
  return path.join(
    environment.HOME || os.userInfo().homedir,
    '.claude',
    'skills',
    'phone-notify',
    'scripts',
    'tg-canonical.mjs',
  );
}

const RESOLVER_SCRIPT = `${MODULE_LOADER_SCRIPT}
const [, executable, stateRootArg, environmentJson] = process.argv.slice(1);
const environment = JSON.parse(environmentJson);
const { entry, identity } = inspectEntry(executable);
const owner = await loadOwner(pathToFileURL(entry).href);
const flags = stateRootArg ? { 'state-root': stateRootArg } : {};
if (typeof owner.resolveStateRoot !== 'function') moduleFailure(failure.STATE_ROOT);
const stateRoot = owner.resolveStateRoot(flags, environment);
if (typeof owner.canonicalPathsFor !== 'function') moduleFailure(failure.PATHS);
const paths = owner.canonicalPathsFor(stateRoot, environment);
verifyEntry(executable, identity);
process.stdout.write(JSON.stringify({
  identity,
  paths: {
    root: paths.root,
    stateDir: paths.stateDir,
    questionDir: paths.questionDir,
    answerDir: paths.answerDir,
    answeredDir: paths.answeredDir,
    claimsDir: paths.claimsDir,
    claimsDoneDir: paths.claimsDoneDir,
    acceptsFile: paths.acceptsFile,
    disarmFile: paths.disarmFile,
  },
}));
`;

const OPERATION_SENTINEL = 'run-canonical-operation';

// Question and menu text travel on stdin into the owner's own entrypoint: other accounts can read argv.
const OPERATION_SCRIPT = `${MODULE_LOADER_SCRIPT}
import { registerHooks } from 'node:module';

const [, executable, identity] = process.argv.slice(1);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const args = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const entry = verifyEntry(executable, identity);
const entryUrl = pathToFileURL(entry).href;
// Recheck the entry while Node reads it, before the CLI's top-level code can run.
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url !== entryUrl) return nextLoad(url, context);
    verifyEntry(executable, identity);
    const loaded = nextLoad(url, context);
    verifyEntry(executable, identity);
    return loaded;
  },
});
process.argv = [process.argv[0], entry, ...args];
try {
  await import(entryUrl);
} finally {
  hooks.deregister();
}
`;

function copyEnvironment(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };

  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) {
      delete environment[key];
    } else {
      environment[key] = value;
    }
  }

  return environment;
}

function ownerEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  const selected: Record<string, string> = {};

  for (const key of ['HOME', 'TELEGRAM_ROOT', 'TG_CANONICAL_STATE_ROOT']) {
    const value = environment[key];
    if (typeof value === 'string') {
      selected[key] = value;
    }
  }

  return selected;
}

function normalizedPaths(raw: unknown): CanonicalPaths {
  if (!raw || typeof raw !== 'object') {
    throw new CanonicalRouteError('canonical owner returned no paths');
  }

  const candidate = raw as Record<string, unknown>;
  const paths = {} as Record<CanonicalPathKey, string>;

  for (const key of CANONICAL_PATH_KEYS) {
    const value = candidate[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new CanonicalRouteError(`canonical owner returned invalid path: ${key}`);
    }
    paths[key] = path.resolve(value);
  }

  return paths as CanonicalPaths;
}

function parseResolverPayload(stdout: string): ResolverPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new CanonicalRouteError('canonical path resolver returned invalid JSON');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new CanonicalRouteError('canonical path resolver returned invalid data');
  }

  const { paths: rawPaths, identity } = parsed as Record<string, unknown>;
  const paths = normalizedPaths(rawPaths);
  if (typeof identity !== 'string') throw new CanonicalRouteError('canonical path resolver returned no module identity');
  return { paths, identity };
}

async function resolveOwnerPaths(
  executable: string,
  stateRoot: string | undefined,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  maxOutputBytes: number,
): Promise<ResolverPayload> {
  const execution = await executeFile(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      RESOLVER_SCRIPT,
      RESOLVER_SENTINEL,
      executable,
      stateRoot ?? '',
      JSON.stringify(ownerEnvironment(environment)),
    ],
    environment,
    signal,
    maxOutputBytes,
  );

  // Only the caller's abort is a cancel. A signal the caller did not send is a failure, named below.
  if (execution.error?.code === CANONICAL_ERROR_CODES.CANCELLED) {
    throw new CanonicalRouteError('canonical path resolver was cancelled');
  }
  if (execution.exitCode !== 0) {
    throw moduleLoadError(executable, execution.stderr) ??
      new CanonicalRouteError(processFailureReason('canonical path resolver', 'failed', execution));
  }

  return parseResolverPayload(execution.stdout);
}

function samePaths(left: CanonicalPaths, right: CanonicalPaths): boolean {
  return CANONICAL_PATH_KEYS.every((key) => left[key] === right[key]);
}

function replayEnvironment(
  environment: NodeJS.ProcessEnv,
  telegramRoot: string,
): NodeJS.ProcessEnv {
  const replay = copyEnvironment(environment);
  replay.TELEGRAM_ROOT = telegramRoot;
  delete replay.TG_CANONICAL_STATE_ROOT;
  return replay;
}

function unknownResult(
  operation: CanonicalOperation,
  error: CanonicalProcessError,
  execution?: Partial<ProcessExecution>,
): CanonicalOperationResult {
  return {
    operation,
    status: CANONICAL_RUN_STATUSES.UNKNOWN,
    payload: null,
    stdout: execution?.stdout ?? '',
    stderr: execution?.stderr ?? '',
    exitCode: execution?.exitCode ?? null,
    signal: execution?.signal ?? null,
    error,
  };
}

function operationArguments(
  operation: CanonicalOperation,
  input: CanonicalOperationInput,
): string[] {
  switch (operation) {
    case CANONICAL_OPERATIONS.REGISTER: {
      const register = input as CanonicalRegisterInput;
      const menu = typeof register.menu === 'string'
        ? register.menu
        : JSON.stringify(register.menu);
      const args = [
        operation,
        '--namespace',
        register.namespace,
        '--request-id',
        register.requestId,
        '--target',
        register.target,
        '--head',
        register.head ?? '-',
        '--question',
        register.question,
        '--menu',
        menu,
      ];
      if (register.ttlHours !== undefined) {
        args.push('--ttl', String(register.ttlHours));
      }
      if (register.noResearch) {
        args.push('--no-research');
      }
      return args;
    }
    case CANONICAL_OPERATIONS.SETTLE: {
      const settle = input as CanonicalSettleInput;
      return [
        operation,
        '--qid',
        settle.qid,
        '--generation',
        settle.generation,
        '--target',
        settle.target,
        '--selected',
        settle.selected,
        '--provenance',
        settle.provenance,
      ];
    }
    case CANONICAL_OPERATIONS.READ: {
      const read = input as CanonicalReadInput;
      return [
        operation,
        '--qid',
        read.qid,
        '--generation',
        read.generation,
      ];
    }
  }

  throw new CanonicalRouteError(`unsupported canonical operation: ${operation}`);
}

function parsedPayload(stdout: string): CanonicalCliPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  return parsed as CanonicalCliPayload;
}

function operationResult(
  operation: CanonicalOperation,
  execution: ProcessExecution,
): CanonicalOperationResult {
  if (
    execution.signal ||
    execution.error?.code === CANONICAL_ERROR_CODES.CANCELLED ||
    execution.error?.code === CANONICAL_ERROR_CODES.OUTPUT_OVERFLOW ||
    execution.exitCode === null
  ) {
    return unknownResult(operation, execution.error ?? {
      code: execution.signal ?? CANONICAL_ERROR_CODES.UNKNOWN_CHILD,
      message: 'canonical child outcome is unknown',
    }, execution);
  }

  const payload = parsedPayload(execution.stdout);
  if (!payload || typeof payload.ok !== 'boolean') {
    return unknownResult(operation, {
      code: CANONICAL_ERROR_CODES.INVALID_OUTPUT,
      message: 'canonical child returned no complete JSON result',
    }, execution);
  }

  if (payload.ok === true && payload.operation !== operation) {
    return unknownResult(operation, {
      code: CANONICAL_ERROR_CODES.OPERATION_MISMATCH,
      message: 'canonical child returned a different operation',
    }, execution);
  }

  const complete = execution.exitCode === 0 || payload.ok === false;
  if (!complete) {
    return unknownResult(operation, execution.error ?? {
      code: execution.exitCode,
      message: 'canonical child failed without an explicit canonical result',
    }, execution);
  }

  return {
    operation,
    status: CANONICAL_RUN_STATUSES.COMPLETE,
    payload,
    stdout: execution.stdout,
    stderr: execution.stderr,
    exitCode: execution.exitCode,
    signal: execution.signal,
    error: execution.error,
  };
}

export async function resolveCanonicalRoute(
  options: CanonicalRouteOptions = {},
): Promise<CanonicalRoute> {
  const environment = copyEnvironment(options.environment);
  const executable = path.resolve(options.executable ?? defaultCanonicalCli(environment));
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const initial = await resolveOwnerPaths(
    executable,
    options.stateRoot,
    environment,
    options.signal,
    maxOutputBytes,
  );
  const replayStateRoot = path.dirname(initial.paths.stateDir);
  const replayTelegramRoot = initial.paths.root;
  const checkedEnvironment = replayEnvironment(environment, replayTelegramRoot);
  const checked = await resolveOwnerPaths(
    executable,
    replayStateRoot,
    checkedEnvironment,
    options.signal,
    maxOutputBytes,
  );

  if (initial.identity !== checked.identity) throw moduleChangedError(executable);
  if (!samePaths(initial.paths, checked.paths)) {
    throw new CanonicalRouteError(
      'canonical route changed while deriving replay locations',
      CANONICAL_ERROR_CODES.ROUTE_DRIFT,
    );
  }

  const route: CanonicalRoute = {
    executable,
    paths: initial.paths,
    replay: {
      executable,
      stateRoot: replayStateRoot,
      telegramRoot: replayTelegramRoot,
      args: ['--state-root', replayStateRoot],
      environment: { TELEGRAM_ROOT: replayTelegramRoot },
    },
  };
  selectedModules.set(route, checked.identity);
  return route;
}

async function verifyReplay(
  route: CanonicalRoute,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  maxOutputBytes: number,
): Promise<string> {
  const replay = replayEnvironment(environment, route.replay.telegramRoot);
  const checked = await resolveOwnerPaths(
    route.replay.executable,
    route.replay.stateRoot,
    replay,
    signal,
    maxOutputBytes,
  );
  const selected = selectedModules.get(route);
  if (selected !== undefined && selected !== checked.identity) throw moduleChangedError(route.replay.executable);

  if (!samePaths(route.paths, checked.paths)) {
    throw new CanonicalRouteError(
      'canonical replay locations no longer match the selected route',
      CANONICAL_ERROR_CODES.ROUTE_DRIFT,
    );
  }
  return checked.identity;
}

async function runCanonicalOperationImpl(
  route: CanonicalRoute,
  operation: CanonicalOperation,
  input: CanonicalOperationInput,
  options: CanonicalRouteOptions = {},
): Promise<CanonicalOperationResult> {
  if (options.signal?.aborted) {
    return unknownResult(operation, {
      code: CANONICAL_ERROR_CODES.CANCELLED,
      message: 'canonical operation was cancelled before execution',
    });
  }

  const environment = copyEnvironment(options.environment);
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  let identity: string;
  try {
    identity = await verifyReplay(route, environment, options.signal, maxOutputBytes);
  } catch (error) {
    if (options.signal?.aborted) {
      return unknownResult(operation, {
        code: CANONICAL_ERROR_CODES.CANCELLED,
        message: 'canonical operation was cancelled while checking its route',
      });
    }
    throw error;
  }

  const replay = replayEnvironment(environment, route.replay.telegramRoot);
  const execution = await executeFile(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      OPERATION_SCRIPT,
      OPERATION_SENTINEL,
      route.replay.executable,
      identity,
    ],
    replay,
    options.signal,
    maxOutputBytes,
    JSON.stringify([...operationArguments(operation, input), ...route.replay.args]),
  );
  if (execution.exitCode !== 0) {
    const error = moduleLoadError(route.replay.executable, execution.stderr);
    if (error) throw error;
  }
  return operationResult(operation, execution);
}

export function runCanonicalOperation(
  route: CanonicalRoute,
  operation: typeof CANONICAL_OPERATIONS.REGISTER,
  input: CanonicalRegisterInput,
  options?: CanonicalRouteOptions,
): Promise<CanonicalOperationResult>;
export function runCanonicalOperation(
  route: CanonicalRoute,
  operation: typeof CANONICAL_OPERATIONS.SETTLE,
  input: CanonicalSettleInput,
  options?: CanonicalRouteOptions,
): Promise<CanonicalOperationResult>;
export function runCanonicalOperation(
  route: CanonicalRoute,
  operation: typeof CANONICAL_OPERATIONS.READ,
  input: CanonicalReadInput,
  options?: CanonicalRouteOptions,
): Promise<CanonicalOperationResult>;
export function runCanonicalOperation(
  route: CanonicalRoute,
  operation: CanonicalOperation,
  input: CanonicalOperationInput,
  options?: CanonicalRouteOptions,
): Promise<CanonicalOperationResult> {
  return runCanonicalOperationImpl(route, operation, input, options);
}
