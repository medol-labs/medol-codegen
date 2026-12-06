import {createHash, randomUUID} from 'node:crypto';
import {existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

export function journeyRunFingerprint(value) {
  const sort = item => {
    if (Array.isArray(item)) return item.map(sort);
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, sort(item[key])]));
  };
  return createHash('sha256').update(JSON.stringify(sort(value))).digest('hex');
}

function runDirectory(root, runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(runId)) {
    throw new Error('A valid journey run ID is required.');
  }
  return resolve(root, 'simulation/reports/workflows', runId);
}

function files(root, runId, phase) {
  const directory = runDirectory(root, runId);
  return {
    directory, requestFile: resolve(directory, `journey-${phase}-request.json`),
    reportFile: resolve(directory, `journey-${phase}-result.json`)
  };
}

export function readJourneyRun(root, runId) {
  return Object.fromEntries(['preparation', 'execution'].map(phase => {
    const {requestFile, reportFile} = files(root, runId, phase);
    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8'))
      : {runId, status: existsSync(requestFile) ? 'pending-reconciliation' : 'not-started'};
    return [phase, report];
  }));
}

// A hard link publishes a complete request record atomically across local CLI processes.
export async function executeJourneyPhase(root, runId, phase, request, execute) {
  if (!['preparation', 'execution'].includes(phase)) throw new Error('Unknown journey run phase.');
  const {directory, requestFile, reportFile} = files(root, runId, phase);
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const fingerprint = journeyRunFingerprint(request);
  const temp = resolve(directory, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify({runId, fingerprint}), {flag: 'wx', mode: 0o600});
    linkSync(temp, requestFile);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = JSON.parse(readFileSync(requestFile, 'utf8'));
    if (previous.fingerprint !== fingerprint) throw new Error('Run ID already belongs to a different journey request.');
    return existsSync(reportFile)
      ? {reused: true, report: JSON.parse(readFileSync(reportFile, 'utf8'))}
      : {reused: true, report: {runId, status: 'pending-reconciliation'}};
  } finally {
    rmSync(temp, {force: true});
  }
  // A missing phase result can mean that a business write reached a live service.
  // Preserve the reservation so retries never repeat that write automatically.
  const report = await execute();
  try {
    writeFileSync(temp, JSON.stringify(report, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    renameSync(temp, reportFile);
  } finally {
    rmSync(temp, {force: true});
  }
  return {reused: false, report};
}
