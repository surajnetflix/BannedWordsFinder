'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { main, collectDiffs } = require('../index.js');

const PR_DIFF = `diff --git a/app.js b/app.js
--- a/app.js
+++ b/app.js
@@ -1,2 +1,3 @@
 const x = 1;
+const vendor = "Google"; // banned
 const y = 2;`;

const CLEAN_DIFF = `diff --git a/app.js b/app.js
--- a/app.js
+++ b/app.js
@@ -1,2 +1,3 @@
 const x = 1;
+const vendor = "Acme";
 const y = 2;`;

/**
 * Run main() inside a fully simulated Actions environment with a stubbed
 * global fetch. Returns { exitCode, stdout, outputs }.
 */
async function runAction({ eventName, event, diffText, inputs = {} }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bwf-'));
  const eventPath = path.join(tmp, 'event.json');
  const outputPath = path.join(tmp, 'output.txt');
  const summaryPath = path.join(tmp, 'summary.md');
  fs.writeFileSync(eventPath, JSON.stringify(event));
  fs.writeFileSync(outputPath, '');
  fs.writeFileSync(summaryPath, '');

  const savedEnv = { ...process.env };
  const savedFetch = global.fetch;
  const savedWrite = process.stdout.write;
  const savedExitCode = process.exitCode;
  let stdout = '';

  // Isolate env: strip any INPUT_* the host runner may have set.
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('INPUT_')) delete process.env[k];
  }
  process.env.GITHUB_REPOSITORY = 'owner/repo';
  process.env.GITHUB_EVENT_NAME = eventName;
  process.env.GITHUB_EVENT_PATH = eventPath;
  process.env.GITHUB_OUTPUT = outputPath;
  process.env.GITHUB_STEP_SUMMARY = summaryPath;
  process.env.GITHUB_API_URL = 'https://api.github.com';
  process.env.GITHUB_TOKEN = 'x';
  for (const [k, v] of Object.entries(inputs)) {
    process.env['INPUT_' + k.replace(/ /g, '_').toUpperCase()] = v;
  }

  process.exitCode = 0;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => diffText,
  });
  process.stdout.write = (chunk) => {
    stdout += chunk;
    return true;
  };

  try {
    await main();
  } finally {
    const code = process.exitCode;
    process.stdout.write = savedWrite;
    global.fetch = savedFetch;
    process.env = savedEnv;
    process.exitCode = savedExitCode;

    const outputs = {};
    for (const line of fs.readFileSync(outputPath, 'utf8').split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
    const summary = fs.readFileSync(summaryPath, 'utf8');
    fs.rmSync(tmp, { recursive: true, force: true });
    // eslint-disable-next-line no-unsafe-finally
    return { exitCode: code, stdout, outputs, summary };
  }
}

test('e2e: PR with a banned word fails the job and annotates', async () => {
  const res = await runAction({
    eventName: 'pull_request',
    event: { pull_request: { number: 7 } },
    diffText: PR_DIFF,
  });
  assert.strictEqual(res.exitCode, 1);
  assert.strictEqual(res.outputs.found, 'true');
  assert.strictEqual(res.outputs.count, '1');
  assert.match(res.stdout, /::error file=app\.js,line=2::Banned word "Google"/);
  assert.match(res.summary, /Found \*\*1\*\* banned-word/);
});

test('e2e: annotation escapes workflow-command metacharacters', async () => {
  // Added line contains '::' and '%', which must be escaped so they cannot
  // truncate or inject into the ::error:: command.
  const diff = `diff --git a/app.js b/app.js
--- a/app.js
+++ b/app.js
@@ -0,0 +1 @@
+const u = "Google::x 100%";`;
  const res = await runAction({
    eventName: 'pull_request',
    event: { pull_request: { number: 11 } },
    diffText: diff,
  });
  assert.strictEqual(res.exitCode, 1);
  // Per GitHub's workflow-command spec, message DATA escapes only %, CR, LF
  // (a ':' inside the message is legal and left as-is). Assert the '%' in the
  // content was encoded to %25.
  const errLine = res.stdout.split('\n').find((l) => l.startsWith('::error '));
  assert.ok(errLine, 'expected an ::error annotation');
  const msg = errLine.slice(errLine.indexOf('::', 2) + 2);
  assert.match(msg, /100%25/); // "100%" became "100%25"
  assert.ok(!/[^%]%[^0-9A-F]/.test(msg + ' '), 'no un-encoded % should remain');
});

test('e2e: file path with special chars is property-escaped in annotation', async () => {
  // A file path containing ',' or ':' must be encoded in the property so it
  // cannot break out of the file=...,line=... property list.
  const diff = `diff --git "a/we,ird:name.js" "b/we,ird:name.js"
--- "a/we,ird:name.js"
+++ "b/we,ird:name.js"
@@ -0,0 +1 @@
+Tesla mention`;
  const res = await runAction({
    eventName: 'pull_request',
    event: { pull_request: { number: 12 } },
    diffText: diff,
  });
  assert.strictEqual(res.exitCode, 1);
  const errLine = res.stdout.split('\n').find((l) => l.startsWith('::error '));
  assert.ok(errLine, 'expected an ::error annotation');
  assert.match(errLine, /file=we%2Cird%3Aname\.js/);
});

test('e2e: clean PR passes with exit code 0', async () => {
  const res = await runAction({
    eventName: 'pull_request',
    event: { pull_request: { number: 8 } },
    diffText: CLEAN_DIFF,
  });
  assert.strictEqual(res.exitCode, 0);
  assert.strictEqual(res.outputs.found, 'false');
  assert.strictEqual(res.outputs.count, '0');
  assert.match(res.summary, /No banned words found/);
});

test('e2e: fail-on-match=false warns but exits 0', async () => {
  const res = await runAction({
    eventName: 'pull_request',
    event: { pull_request: { number: 9 } },
    diffText: PR_DIFF,
    inputs: { 'fail-on-match': 'false' },
  });
  assert.strictEqual(res.exitCode, 0);
  assert.strictEqual(res.outputs.found, 'true');
  assert.match(res.stdout, /::warning /);
  assert.doesNotMatch(res.stdout, /::error file/);
});

test('e2e: push with before/after uses compare and finds the word', async () => {
  const res = await runAction({
    eventName: 'push',
    event: { before: 'a'.repeat(40), after: 'b'.repeat(40), commits: [{ id: 'b'.repeat(40) }] },
    diffText: PR_DIFF,
  });
  assert.strictEqual(res.exitCode, 1);
  assert.strictEqual(res.outputs.count, '1');
});

test('e2e: branch deletion (after all zeros) scans nothing', async () => {
  const res = await runAction({
    eventName: 'push',
    event: { before: 'a'.repeat(40), after: '0'.repeat(40) },
    diffText: PR_DIFF, // would match, but should never be fetched/scanned
  });
  assert.strictEqual(res.exitCode, 0);
  assert.strictEqual(res.outputs.found, 'false');
});

test('e2e: custom banned-words input is honoured', async () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+this mentions Acme and nothing else`;
  const res = await runAction({
    eventName: 'pull_request',
    event: { pull_request: { number: 10 } },
    diffText: diff,
    inputs: { 'banned-words': 'Acme,Globex' },
  });
  assert.strictEqual(res.exitCode, 1);
  assert.strictEqual(res.outputs.count, '1');
});

test('collectDiffs: new-branch push (before all zeros) scans each commit', async () => {
  const saved = { ...process.env };
  const savedFetch = global.fetch;
  const urls = [];
  global.fetch = async (url) => {
    urls.push(url);
    return { ok: true, status: 200, statusText: 'OK', text: async () => PR_DIFF };
  };
  process.env.GITHUB_REPOSITORY = 'owner/repo';
  process.env.GITHUB_EVENT_NAME = 'push';
  process.env.GITHUB_API_URL = 'https://api.github.com';
  try {
    const diffs = await collectDiffs(
      { before: '0'.repeat(40), after: 'c'.repeat(40), commits: [{ id: 'c1' }, { id: 'c2' }] },
      'token'
    );
    assert.strictEqual(diffs.length, 2);
    assert.ok(urls[0].endsWith('/repos/owner/repo/commits/c1'));
    assert.ok(urls[1].endsWith('/repos/owner/repo/commits/c2'));
  } finally {
    global.fetch = savedFetch;
    process.env = saved;
  }
});

test('collectDiffs: unsupported event returns no diffs', async () => {
  const saved = { ...process.env };
  process.env.GITHUB_REPOSITORY = 'owner/repo';
  process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
  try {
    const diffs = await collectDiffs({}, 'token');
    assert.deepStrictEqual(diffs, []);
  } finally {
    process.env = saved;
  }
});
