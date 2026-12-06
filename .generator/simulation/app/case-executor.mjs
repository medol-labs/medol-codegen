import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {resolve, dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID, createHash} from 'node:crypto';
import {allSteps, checkCases, checkApproval, checkCaseEnvironment} from './case-design.mjs';
import {createHttpExecutor} from './http-case-executor.mjs';
import {at, compare, resolveInputs} from './flow-values.mjs';
import {executeJourneyPhase, journeyRunFingerprint, readJourneyRun} from './journey-run-record.mjs';
import {journeyInputsFingerprint, validateJourneyInputs, validateJourneyPreparationResult} from './journey-compiler.mjs';
export {resolveInputs} from './flow-values.mjs';


export function validateDataManifest(data, environment) {
  if (environment.status !== 'ready') throw new Error('Deployment must be ready');
  if (data.schemaVersion !== 1) throw new Error('Unsupported data manifest schemaVersion');
  if (!environment.environment || !environment.deploymentId || data.environment !== environment.environment
    || data.deploymentId !== environment.deploymentId) throw new Error('Data belongs to a different or unidentified deployment');
  if (data.status !== 'ready' || !Array.isArray(data.records)) throw new Error('Data manifest must be ready with records');
}

export async function executeCases(plan, environment, data, adapter, options = {}) {
  const journeyRunId = plan.cases?.some(item => item.journey) ? data?.runId : undefined;
  const validRunId = typeof journeyRunId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(journeyRunId);
  const report = {runId: validRunId ? journeyRunId : randomUUID(), status: 'running', cases: [],
    planFingerprint: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
    caseFingerprints: Object.fromEntries((plan.cases || []).map(c => [c.id, createHash('sha256').update(JSON.stringify(c)).digest('hex')]))};
  const save = () => options.record?.(structuredClone(report));
  try {
    if (!adapter.capabilities) throw new Error('Executor must declare capabilities');
    checkCases(plan, {model: options.model, capabilities: adapter.capabilities});
    checkApproval(plan);
    if (plan.execution && data.casePlanFingerprint !== report.planFingerprint) throw new Error('Case data must match the selected execution plan');
    validateDataManifest(data, environment);
    for (const item of plan.cases.filter(item => item.journey)) {
      if (!plan.execution || plan.cases.length !== 1) throw new Error('Journey data requires a single selected journey plan');
      if (data.deploymentFingerprint && data.deploymentFingerprint !== journeyRunFingerprint(environment)) {
        throw new Error('Prepared data belongs to a different deployment snapshot');
      }
      if (journeyRunId !== undefined && !validRunId) throw new Error('Invalid journey run ID in the data manifest');
      validateJourneyInputs(data.inputs, item.journey.parameters);
      if (data.parameterSet) {
        if (data.parameterSet.fingerprint !== journeyInputsFingerprint(data.inputs)) {
          throw new Error('Prepared inputs do not match the parameter set fingerprint');
        }
        report.parameterSet = data.parameterSet;
      }
      for (const entry of item.journey.preparations) {
        validateJourneyPreparationResult(data.records[0]?.journey?.[entry.id], entry.flow.outputs, entry.id);
      }
    }
    checkCaseEnvironment(plan, environment);
    if (typeof adapter.validateEnvironment !== 'function' || typeof adapter.validateData !== 'function') throw new Error('Executor requires live environment and data validators');
    if (typeof adapter.execute !== 'function') throw new Error('Executor requires execute');
    if (plan.cases.some(c => c.cleanupPolicy === 'cleanup') && typeof adapter.cleanup !== 'function') throw new Error('Cleanup is not supported by executor');
    if (plan.cases.some(c => [...c.assertions, ...allSteps(c.steps).flatMap(s => s.assertions || [])].some(a => a.type === 'event')) && typeof adapter.observe !== 'function') throw new Error('Event observation is not supported by executor');
    await adapter.validatePlan?.(plan);
    await adapter.validateEnvironment(environment);
    await adapter.validateData(data, environment);
    for (const item of plan.cases) {
      const result = {id: item.id, status: 'running', steps: [], assertions: []};
      report.cases.push(result);
      const context = {data, environment, steps: {}, variables: {}};
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), item.timeoutMs);
      const bounded = async operation => {
        controller.signal.throwIfAborted();
        let onAbort;
        try {
          return await Promise.race([operation(), new Promise((_, reject) => {
            onAbort = () => reject(new Error('Case timed out'));
            controller.signal.addEventListener('abort', onAbort, {once: true});
          })]);
        } finally { controller.signal.removeEventListener('abort', onAbort); }
      };
      try {
        context.variables = resolveInputs(item.variables || {}, context);
        const runSteps = async (steps, context, results, outerAssertions = []) => {
        for (const step of steps) {
          controller.signal.throwIfAborted();
          const stepResult = {id: step.id, status: 'running',
            ...(step.journeyRow && {journeyRow: step.journeyRow, phase: step.phase})};
          results.push(stepResult);
          if (step.when) {
            const condition = resolveInputs(step.when, context);
            if (!compare(condition.value, condition.operator, condition.expected)) {stepResult.status = 'skipped'; continue;}
          }
          save();
          const assertions = [...(step.assertions || []), ...outerAssertions.filter(a => a.stepId === step.id)];
          let value;
          if (step.type === 'foreach') {
            const values = resolveInputs(step.items, context);
            if (!Array.isArray(values) || (!values.length && step.allowEmpty !== true) || values.length > (step.maxItems || 1000)) throw new Error(`Invalid foreach collection: ${step.id}`);
            const items = [];
            stepResult.iterations = [];
            for (const [index, entry] of values.entries()) {
              const child = {...context, item: entry, index, steps: {...context.steps}, variables: {...context.variables}};
              if (step.as) child[step.as] = entry;
              if (step.indexAs) child[step.indexAs] = index;
              const iteration = {index, steps: [],
                ...(step.iterationEvidence && {target: resolveInputs(step.iterationEvidence, child)})};
              stepResult.iterations.push(iteration);
              await runSteps(step.steps, child, iteration.steps);
              items.push(resolveInputs(step.exports || {index: {$ref: 'index'}}, child));
            }
            value = {status: 'ok', body: {items}};
          } else if (step.type === 'assert') {
            value = {status: 'ok', body: resolveInputs(step.value, context)};
          } else {
            const {assertions: ignored, ...operation} = step;
            value = await bounded(() => adapter.execute(resolveInputs(operation, context), {environment, context, signal: controller.signal}));
          }
          // Rejections must be explicit business responses; transport errors fail the case.
          if (!value || !['ok', 'rejected'].includes(value.status)) throw new Error(`Invalid executor response: ${step.id}`);
          context.steps[step.id] = value;
          if (step.journeyRow && step.evidence) stepResult.output = resolveInputs(step.evidence, context);
          if (value.status === 'rejected' && !assertions.some(a => a.type === 'rejection')) throw new Error(`Unexpected rejection: ${step.id}`);
          for (const assertion of assertions) {
            const expected = resolveInputs(assertion, context);
            let passed;
            if (expected.type === 'rejection') passed = value.status === 'rejected' && value.reason === expected.reason;
            else if (expected.type === 'event') passed = await bounded(() => adapter.observe(expected, {environment, context, signal: controller.signal})) === true;
            else {
              const actual = at(value.body, expected.path);
              passed = compare(actual, expected.operator, expected.expected);
            }
            result.assertions.push({stepId: step.id, type: expected.type, status: passed ? 'passed' : 'failed'});
            save();
            if (!passed) throw new Error(`Assertion failed: ${step.id}/${expected.type}`);
          }
          stepResult.status = 'passed';
          if (step.evidence) stepResult.output = resolveInputs(step.evidence, context);
        }
        };
        await runSteps(item.steps, context, result.steps, item.assertions);
        if (item.exports) result.exports = resolveInputs(item.exports, context);
        result.status = 'passed';
      } catch (error) {
        result.status = 'failed';
        result.error = error.message;
        const markFailed = steps => {for (const step of steps) {if (step.status === 'running') step.status = 'failed'; for (const iteration of step.iterations || []) markFailed(iteration.steps);}};
        markFailed(result.steps);
      } finally {
        clearTimeout(timer);
        controller.abort();
        if (item.cleanupPolicy === 'cleanup') {
          try { await adapter.cleanup({environment, context}); }
          catch { result.status = 'failed'; result.cleanupError = 'Cleanup failed'; }
        }
      }
      save();
      if (result.status !== 'passed') break;
    }
    for (const item of plan.cases.slice(report.cases.length)) report.cases.push({id: item.id, status: 'skipped'});
    report.status = report.cases.every(c => c.status === 'passed') ? 'passed' : 'failed';
  } catch (error) { report.status = 'failed'; report.error = error.message; }
  save();
  return report;
}

export function executeJourneyRun(root, {plan, environment, data, model, adapterFingerprint}, execute) {
  return executeJourneyPhase(root, data.runId, 'execution', {plan, environment, data, model, adapterFingerprint}, execute);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [plan, environment, data, adapterPath, output, model] = process.argv.slice(2);
    if (!output) throw new Error('Usage: execute-cases.mjs <cases> <environment> <data-manifest> <http-config.json|trusted-adapter.mjs> <new-report> [model]');
    const read = path => JSON.parse(readFileSync(path, 'utf8'));
    const inputs = {plan: read(plan), environment: read(environment), data: read(data), model: model ? read(model) : undefined};
    const execute = async () => {
      const adapter = adapterPath.endsWith('.json') ? createHttpExecutor(read(adapterPath))
        : (await import(pathToFileURL(resolve(adapterPath)).href)).default;
      mkdirSync(dirname(resolve(output)), {recursive: true});
      writeFileSync(output, JSON.stringify({status: 'running'}), {flag: 'wx', mode: 0o600});
      return executeCases(inputs.plan, inputs.environment, inputs.data, adapter, {
        model: inputs.model,
        record: report => writeFileSync(output, JSON.stringify(report, null, 2))
      });
    };
    let report;
    if (inputs.plan.cases?.some(item => item.journey)) {
      const {preparation} = readJourneyRun(process.cwd(), inputs.data.runId);
      if (preparation.status !== 'ready' || journeyRunFingerprint(preparation) !== journeyRunFingerprint(inputs.data)
          || preparation.deploymentFingerprint !== journeyRunFingerprint(inputs.environment)) {
        throw new Error('Use the prepared data manifest recorded for this journey run.');
      }
      const adapterFingerprint = createHash('sha256').update(readFileSync(adapterPath)).digest('hex');
      const result = await executeJourneyRun(process.cwd(), {...inputs, adapterFingerprint}, execute);
      report = result.report;
      if (result.reused) console.log(JSON.stringify(report, null, 2));
    } else report = await execute();
    if (report.status !== 'passed') process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
