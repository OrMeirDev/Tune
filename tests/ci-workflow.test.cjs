// The order CI's `test` job depends on: a newly published advisory must fail the job without
// stopping the unit tests, the build or the syntax check, and nothing may make the audit optional.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { REQUIRED } = require('../scripts/ci/release-gate.cjs');

const workflow = (name) => fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', name), 'utf8').replace(/\r\n/g, '\n');
// One job's text without comments: from its key to the next key at the same depth.
const jobOf = (text, id) => {
  const body = text.split(/^jobs:\n/m)[1].split(/^(?=  [\w-]+:\n)/m).find((j) => j.startsWith(`  ${id}:\n`));
  assert.ok(body, `job ${id} not found`);
  return body.replace(/^\s*#.*\n/gm, '');
};
const stepsOf = (job) => job.split(/^    steps:\n/m)[1].split(/^(?=      - )/m);
const only = (steps, command) => {
  const found = steps.flatMap((s, i) => (s.includes(command) ? [i] : []));
  assert.equal(found.length, 1, `exactly one step runs "${command}"`);
  return found[0];
};
const AUDIT = /run: npm audit --audit-level=moderate\n/;

test('an audit finding cannot stop the tests, the build or the syntax check', () => {
  const steps = stepsOf(jobOf(workflow('ci.yml'), 'test'));
  const audit = only(steps, 'npm audit');
  assert.equal(audit, steps.length - 1, 'the audit is the last step');
  const install = only(steps, 'npm ci');
  for (const command of ['npm test', 'npm run build', 'node --check']) {
    const i = only(steps, command);
    assert.ok(i > install && i < audit, command);
    // no condition of their own: they still need a successful npm ci
    assert.doesNotMatch(steps[i], /^\s+if:/m, command);
  }
});

test('the audit stays a required, failing check in CI and before a release', () => {
  const job = jobOf(workflow('ci.yml'), 'test');
  const steps = stepsOf(job);
  const audit = steps[only(steps, 'npm audit')];
  assert.match(audit, AUDIT);
  assert.match(audit, /^\s+if: \$\{\{ !cancelled\(\) \}\}$/m, 'it runs after a failed test too');
  assert.doesNotMatch(job, /continue-on-error/);
  assert.ok(REQUIRED.includes('test'), 'the release gate needs this job');
  assert.doesNotMatch(job, /^    name:/m, 'the job keeps the name the release gate looks for');

  const release = jobOf(workflow('release.yml'), 'release');
  assert.match(stepsOf(release)[only(stepsOf(release), 'npm audit')], AUDIT);
  assert.doesNotMatch(release, /continue-on-error/);
});
