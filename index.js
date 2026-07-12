'use strict';

/**
 * Banned Words Finder — a dependency-free GitHub Action.
 *
 * It inspects ONLY the diff of a pull request or push (the added lines) and
 * fails the job when any configured banned word appears. It never scans the
 * repository contents at large — only what the change introduced.
 */

const fs = require('fs');

const ZERO_SHA = /^0+$/;

// ---------------------------------------------------------------------------
// Configuration helpers
// ---------------------------------------------------------------------------

/** Read an action input the way @actions/core does, via the INPUT_* env var. */
function getInput(name) {
  const key = 'INPUT_' + name.replace(/ /g, '_').toUpperCase();
  return (process.env[key] || '').trim();
}

function getBooleanInput(name, fallback) {
  const raw = getInput(name).toLowerCase();
  if (raw === '') return fallback;
  if (['true', 'yes', '1'].includes(raw)) return true;
  if (['false', 'no', '0'].includes(raw)) return false;
  return fallback;
}

/** Split the comma-separated banned-words input into a clean, unique list. */
function parseWords(input) {
  return Array.from(
    new Set(
      (input || '')
        .split(',')
        .map((w) => w.trim())
        .filter((w) => w.length > 0)
    )
  );
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a matcher regex for each word. Global flag so we can count every
 * occurrence on a line, not just the first.
 *
 * Whole-word mode uses `(?<!\w)word(?!\w)` rather than `\bword\b`. `\b` is a
 * transition between a word and a non-word char, so for a word that begins or
 * ends with a non-word character (e.g. "C++", ".NET", "C#", or an accented
 * word), `\bword\b` inverts the intent — it would miss the standalone token and
 * match it only inside a larger one. The lookaround form simply requires that
 * the match is not directly adjacent to another word character, which is the
 * correct "whole word" semantics for every kind of token.
 */
function buildMatchers(words, { caseSensitive, wholeWord }) {
  const flags = caseSensitive ? 'g' : 'gi';
  // When matching case-insensitively, "Google" and "google" compile to the
  // same matcher and would each count the same occurrence — dedupe by the
  // effective (lowercased) key so one physical hit is counted once.
  const seen = new Set();
  const matchers = [];
  for (const word of words) {
    const key = caseSensitive ? word : word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const core = escapeRegExp(word);
    const pattern = wholeWord ? `(?<!\\w)${core}(?!\\w)` : core;
    matchers.push({ word, regex: new RegExp(pattern, flags) });
  }
  return matchers;
}

// ---------------------------------------------------------------------------
// Diff parsing
// ---------------------------------------------------------------------------

/**
 * Walk a unified diff and yield the added lines only (lines that start with a
 * single '+', excluding the '+++' file header). Tracks the destination file
 * path and the new-file line number so findings can be annotated precisely.
 *
 * @returns {Array<{file: string, line: number, content: string}>}
 */
function extractAddedLines(diffText) {
  const added = [];
  if (!diffText) return added;

  let currentFile = null;
  let newLineNo = 0;

  const lines = diffText.split('\n');
  for (const raw of lines) {
    // New file header block. "+++ b/path" names the destination file.
    if (raw.startsWith('+++ ')) {
      const path = raw.slice(4).trim();
      currentFile = normalizeDiffPath(path);
      continue;
    }
    // "--- a/path" is the source header; ignore it (do not treat as removal).
    if (raw.startsWith('--- ')) continue;

    // Hunk header: "@@ -oldStart,oldLen +newStart,newLen @@". Reset the
    // running new-file line counter to the hunk's starting line.
    if (raw.startsWith('@@')) {
      const m = /\+(\d+)/.exec(raw.slice(2));
      newLineNo = m ? parseInt(m[1], 10) : 0;
      continue;
    }

    // "diff --git", "index ", "similarity", "rename", "new file", etc.
    // These carry no line content and must not advance the line counter.
    if (
      raw.startsWith('diff ') ||
      raw.startsWith('index ') ||
      raw.startsWith('old mode') ||
      raw.startsWith('new mode') ||
      raw.startsWith('deleted file') ||
      raw.startsWith('new file') ||
      raw.startsWith('similarity ') ||
      raw.startsWith('rename ') ||
      raw.startsWith('copy ') ||
      raw.startsWith('Binary files')
    ) {
      continue;
    }

    // "\ No newline at end of file" — advances nothing.
    if (raw.startsWith('\\')) continue;

    // Only meaningful once we are inside a hunk (newLineNo > 0).
    if (newLineNo === 0) continue;

    if (raw.startsWith('+')) {
      added.push({
        file: currentFile,
        line: newLineNo,
        content: raw.slice(1),
      });
      newLineNo += 1;
    } else if (raw.startsWith('-')) {
      // Removed line — does not exist in the new file, don't advance.
    } else {
      // Context line (starts with ' ' or is empty) — advances the new file.
      newLineNo += 1;
    }
  }

  return added;
}

/** Turn a diff path like "b/src/app.js" or "\"b/a b.js\"" into a clean path. */
function normalizeDiffPath(path) {
  let p = path;
  // Git quotes paths containing unusual characters.
  if (p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1);
  }
  if (p === '/dev/null') return null;
  if (p.startsWith('a/') || p.startsWith('b/')) p = p.slice(2);
  return p;
}

/**
 * Scan the added lines of a diff for banned words.
 *
 * @returns {Array<{file: string, line: number, word: string, content: string}>}
 */
function scanDiff(diffText, matchers) {
  const findings = [];
  const addedLines = extractAddedLines(diffText);

  for (const { file, line, content } of addedLines) {
    for (const { word, regex } of matchers) {
      regex.lastIndex = 0; // global regexes are stateful; reset before reuse
      let count = 0;
      let prevIndex = -1;
      let m;
      while ((m = regex.exec(content)) !== null) {
        count += 1;
        // Guard against a zero-width match (empty word) stalling the loop at
        // any position: if lastIndex didn't advance, step it forward manually.
        if (regex.lastIndex === prevIndex || m[0].length === 0) {
          regex.lastIndex += 1;
        }
        prevIndex = regex.lastIndex;
      }
      for (let i = 0; i < count; i += 1) {
        findings.push({ file, line, word, content: content.trim() });
      }
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// GitHub API
// ---------------------------------------------------------------------------

function apiBase() {
  return process.env.GITHUB_API_URL || 'https://api.github.com';
}

async function fetchDiff(url, token) {
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github.v3.diff',
      Authorization: token ? `Bearer ${token}` : undefined,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'banned-words-finder',
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(
      `GitHub API request failed (${res.status} ${res.statusText}) for ${url}\n${body}`
    );
  }
  return res.text();
}

/**
 * Resolve the set of diffs to scan for the current event. Returns an array of
 * unified-diff strings.
 */
async function collectDiffs(event, token) {
  const repo = process.env.GITHUB_REPOSITORY; // "owner/name"
  const eventName = process.env.GITHUB_EVENT_NAME;
  const base = apiBase();

  if (!repo) {
    throw new Error('GITHUB_REPOSITORY is not set — are we running in Actions?');
  }

  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    const number = event.pull_request && event.pull_request.number;
    if (!number) throw new Error('Could not determine pull request number from the event payload.');
    const url = `${base}/repos/${repo}/pulls/${number}`;
    log(`Fetching diff for pull request #${number}`);
    return [await fetchDiff(url, token)];
  }

  if (eventName === 'push') {
    const before = event.before || '';
    const after = event.after || '';

    // Branch deletion — nothing was added, nothing to scan.
    if (ZERO_SHA.test(after)) {
      log('Push deletes a ref (after == 0). Nothing to scan.');
      return [];
    }

    // Normal push with a real "before": one compare call is the exact diff.
    if (before && !ZERO_SHA.test(before)) {
      const url = `${base}/repos/${repo}/compare/${before}...${after}`;
      log(`Fetching diff for push ${short(before)}...${short(after)}`);
      return [await fetchDiff(url, token)];
    }

    // New branch / first push (before == 0). Scan each pushed commit's diff.
    const commits = Array.isArray(event.commits) ? event.commits : [];
    if (commits.length === 0) {
      // Fall back to the head commit alone.
      const url = `${base}/repos/${repo}/commits/${after}`;
      log(`New ref; scanning head commit ${short(after)}`);
      return [await fetchDiff(url, token)];
    }
    log(`New ref; scanning ${commits.length} pushed commit(s)`);
    const diffs = [];
    for (const c of commits) {
      const url = `${base}/repos/${repo}/commits/${c.id}`;
      diffs.push(await fetchDiff(url, token));
    }
    return diffs;
  }

  log(`Event "${eventName}" is not a pull_request or push — skipping (diff-only action).`);
  return [];
}

// ---------------------------------------------------------------------------
// Output / reporting
// ---------------------------------------------------------------------------

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

function short(sha) {
  return (sha || '').slice(0, 8);
}

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  fs.appendFileSync(file, `${name}=${value}\n`);
}

function writeSummary(findings, words) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const lines = ['# Banned Words Finder', ''];
  lines.push(`Checked for: ${words.map((w) => `\`${w}\``).join(', ')}`, '');
  if (findings.length === 0) {
    lines.push('✅ No banned words found in the diff.');
  } else {
    lines.push(`❌ Found **${findings.length}** banned-word occurrence(s):`, '');
    lines.push('| File | Line | Word | Content |');
    lines.push('| --- | --- | --- | --- |');
    for (const f of findings) {
      const content = f.content.length > 80 ? `${f.content.slice(0, 77)}...` : f.content;
      lines.push(
        `| ${f.file || '(unknown)'} | ${f.line} | \`${f.word}\` | ${escapeCell(content)} |`
      );
    }
  }
  fs.appendFileSync(file, `${lines.join('\n')}\n`);
}

function escapeCell(text) {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

// GitHub workflow-command escaping. The message body and property values carry
// arbitrary diff content, which may contain '::', '%', or newlines that would
// otherwise truncate or corrupt the command. See:
// https://docs.github.com/actions/using-workflows/workflow-commands-for-github-actions
function escapeCommandData(text) {
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function escapeCommandProperty(text) {
  return escapeCommandData(text).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function annotate(finding, level) {
  const loc = finding.file
    ? ` file=${escapeCommandProperty(finding.file)},line=${finding.line}`
    : '';
  const msg = escapeCommandData(
    `Banned word "${finding.word}" found in added line: ${finding.content}`
  );
  log(`::${level}${loc}::${msg}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const token = getInput('token') || process.env.GITHUB_TOKEN || '';
  const words = parseWords(getInput('banned-words') || 'Nvidia,Tesla,Microsoft,Google,Anthropic');
  const caseSensitive = getBooleanInput('case-sensitive', false);
  const wholeWord = getBooleanInput('whole-word', true);
  const failOnMatch = getBooleanInput('fail-on-match', true);

  if (words.length === 0) {
    log('No banned words configured — nothing to do.');
    setOutput('found', 'false');
    setOutput('count', '0');
    return;
  }

  log(`Banned words: ${words.join(', ')}`);
  log(`Options: case-sensitive=${caseSensitive}, whole-word=${wholeWord}, fail-on-match=${failOnMatch}`);

  const eventPath = process.env.GITHUB_EVENT_PATH;
  let event = {};
  if (eventPath && fs.existsSync(eventPath)) {
    event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  }

  const matchers = buildMatchers(words, { caseSensitive, wholeWord });
  const diffs = await collectDiffs(event, token);

  const findings = [];
  for (const diff of diffs) {
    findings.push(...scanDiff(diff, matchers));
  }

  setOutput('found', findings.length > 0 ? 'true' : 'false');
  setOutput('count', String(findings.length));
  writeSummary(findings, words);

  if (findings.length === 0) {
    log('✅ No banned words found in the diff.');
    return;
  }

  const level = failOnMatch ? 'error' : 'warning';
  log(`Found ${findings.length} banned-word occurrence(s) in the diff:`);
  for (const f of findings) {
    annotate(f, level);
  }

  if (failOnMatch) {
    process.exitCode = 1;
  }
}

// Only run when executed directly (so the helpers can be unit-tested).
if (require.main === module) {
  main().catch((err) => {
    log(`::error::${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  parseWords,
  escapeRegExp,
  getBooleanInput,
  buildMatchers,
  extractAddedLines,
  normalizeDiffPath,
  scanDiff,
  collectDiffs,
};
