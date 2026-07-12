'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  parseWords,
  escapeRegExp,
  buildMatchers,
  extractAddedLines,
  normalizeDiffPath,
  scanDiff,
} = require('../index.js');

const DEFAULT_WORDS = ['Nvidia', 'Tesla', 'Microsoft', 'Google', 'Anthropic'];

function matchers(opts = {}) {
  return buildMatchers(DEFAULT_WORDS, {
    caseSensitive: opts.caseSensitive || false,
    wholeWord: opts.wholeWord !== undefined ? opts.wholeWord : true,
  });
}

// --------------------------------------------------------------------------
// parseWords
// --------------------------------------------------------------------------

test('parseWords trims, drops blanks, and dedupes', () => {
  assert.deepStrictEqual(parseWords(' a , b ,, a , c '), ['a', 'b', 'c']);
  assert.deepStrictEqual(parseWords(''), []);
  assert.deepStrictEqual(parseWords('   '), []);
});

// --------------------------------------------------------------------------
// escapeRegExp
// --------------------------------------------------------------------------

test('escapeRegExp escapes regex metacharacters', () => {
  const matcher = buildMatchers(['C++'], { caseSensitive: false, wholeWord: false });
  assert.strictEqual(matcher[0].regex.test('I love C++ code'), true);
});

// --------------------------------------------------------------------------
// normalizeDiffPath
// --------------------------------------------------------------------------

test('normalizeDiffPath strips a/ and b/ prefixes', () => {
  assert.strictEqual(normalizeDiffPath('b/src/app.js'), 'src/app.js');
  assert.strictEqual(normalizeDiffPath('a/src/app.js'), 'src/app.js');
});

test('normalizeDiffPath handles /dev/null and quoted paths', () => {
  assert.strictEqual(normalizeDiffPath('/dev/null'), null);
  assert.strictEqual(normalizeDiffPath('"b/a b.js"'), 'a b.js');
});

// --------------------------------------------------------------------------
// extractAddedLines
// --------------------------------------------------------------------------

const SIMPLE_DIFF = `diff --git a/foo.txt b/foo.txt
index 0000000..1111111 100644
--- a/foo.txt
+++ b/foo.txt
@@ -1,3 +1,4 @@
 context line
-removed line
+added line one
+added line two
 trailing context`;

test('extractAddedLines returns only added lines with correct paths', () => {
  const added = extractAddedLines(SIMPLE_DIFF);
  assert.deepStrictEqual(
    added.map((a) => a.content),
    ['added line one', 'added line two']
  );
  assert.ok(added.every((a) => a.file === 'foo.txt'));
});

test('extractAddedLines computes new-file line numbers', () => {
  const added = extractAddedLines(SIMPLE_DIFF);
  // Hunk starts at new line 1: context(1), removed(no advance), +one(2), +two(3)
  assert.strictEqual(added[0].line, 2);
  assert.strictEqual(added[1].line, 3);
});

test('extractAddedLines never treats +++ header as an added line', () => {
  const added = extractAddedLines(SIMPLE_DIFF);
  assert.ok(!added.some((a) => a.content.startsWith('+ b/foo.txt')));
});

test('extractAddedLines ignores removed lines entirely', () => {
  const added = extractAddedLines(SIMPLE_DIFF);
  assert.ok(!added.some((a) => a.content.includes('removed')));
});

test('extractAddedLines handles multiple hunks and multiple files', () => {
  const diff = `diff --git a/one.txt b/one.txt
--- a/one.txt
+++ b/one.txt
@@ -1 +1,2 @@
 keep
+Google here
diff --git a/two.txt b/two.txt
--- a/two.txt
+++ b/two.txt
@@ -10,2 +10,3 @@
 ctx
+Tesla there
 ctx2`;
  const added = extractAddedLines(diff);
  assert.strictEqual(added.length, 2);
  assert.deepStrictEqual(added[0], { file: 'one.txt', line: 2, content: 'Google here' });
  assert.deepStrictEqual(added[1], { file: 'two.txt', line: 11, content: 'Tesla there' });
});

test('extractAddedLines handles new-file additions (--- /dev/null)', () => {
  const diff = `diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..2222222
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+first Anthropic
+second`;
  const added = extractAddedLines(diff);
  assert.strictEqual(added.length, 2);
  assert.strictEqual(added[0].file, 'new.txt');
  assert.strictEqual(added[0].line, 1);
  assert.strictEqual(added[1].line, 2);
});

test('extractAddedLines ignores "\\ No newline at end of file"', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -1 +1 @@
-old
+Microsoft
\\ No newline at end of file`;
  const added = extractAddedLines(diff);
  assert.strictEqual(added.length, 1);
  assert.strictEqual(added[0].content, 'Microsoft');
});

test('extractAddedLines does not count content before any hunk', () => {
  // The "+++ b/..." and file headers precede the first @@ and must not count.
  const added = extractAddedLines(SIMPLE_DIFF);
  assert.strictEqual(added.length, 2);
});

// --------------------------------------------------------------------------
// scanDiff — the end-to-end behaviour
// --------------------------------------------------------------------------

test('scanDiff finds a banned word in an added line', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -1 +1,2 @@
 keep
+We should mention Google in the docs`;
  const findings = scanDiff(diff, matchers());
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].word, 'Google');
  assert.strictEqual(findings[0].file, 'f.txt');
  assert.strictEqual(findings[0].line, 2);
});

test('scanDiff does NOT flag banned words in removed lines', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -1,2 +1 @@
-Delete this Tesla reference
 keep`;
  const findings = scanDiff(diff, matchers());
  assert.strictEqual(findings.length, 0);
});

test('scanDiff does NOT flag banned words in context lines', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -1,2 +1,3 @@
 This context has Microsoft in it
 more context
+a clean added line`;
  const findings = scanDiff(diff, matchers());
  assert.strictEqual(findings.length, 0);
});

test('scanDiff counts multiple occurrences on a single line', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+Google and Google and Tesla`;
  const findings = scanDiff(diff, matchers());
  assert.strictEqual(findings.length, 3);
});

test('scanDiff whole-word mode ignores substrings', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+Googleplex and Googler and antigoogleism`;
  // Letters adjacent on both sides should NOT match in whole-word mode.
  const findings = scanDiff(diff, matchers({ wholeWord: true }));
  assert.strictEqual(findings.length, 0);
});

test('scanDiff whole-word mode DOES match across punctuation boundaries', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+Contact Google-support or "Tesla".`;
  // Hyphen and quote are word boundaries, so these are whole-word matches.
  const findings = scanDiff(diff, matchers({ wholeWord: true }));
  assert.deepStrictEqual(new Set(findings.map((f) => f.word)), new Set(['Google', 'Tesla']));
});

test('scanDiff non-whole-word mode matches substrings', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+Googleplex`;
  const findings = scanDiff(diff, matchers({ wholeWord: false }));
  assert.strictEqual(findings.length, 1);
});

test('scanDiff is case-insensitive by default', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+we love nVIDIA products`;
  const findings = scanDiff(diff, matchers());
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].word, 'Nvidia');
});

test('scanDiff case-sensitive mode respects exact case', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1,2 @@
+nvidia lowercase should not match
+Nvidia should match`;
  const findings = scanDiff(diff, matchers({ caseSensitive: true }));
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].line, 2);
});

test('scanDiff returns nothing for an empty diff', () => {
  assert.deepStrictEqual(scanDiff('', matchers()), []);
});

test('scanDiff flags each distinct banned word on the same line separately', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+Google, Tesla, and Microsoft walk into a bar`;
  const findings = scanDiff(diff, matchers());
  assert.deepStrictEqual(new Set(findings.map((f) => f.word)), new Set(['Google', 'Tesla', 'Microsoft']));
  assert.strictEqual(findings.length, 3);
});

// --------------------------------------------------------------------------
// whole-word matching for words bounded by non-word characters
// --------------------------------------------------------------------------

function customMatchers(words, opts = {}) {
  return buildMatchers(words, {
    caseSensitive: opts.caseSensitive || false,
    wholeWord: opts.wholeWord !== undefined ? opts.wholeWord : true,
  });
}

test('whole-word matches standalone tokens that end with a non-word char (C++)', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1,2 @@
+using C++ here
+ends with C++`;
  const findings = scanDiff(diff, customMatchers(['C++']));
  assert.strictEqual(findings.length, 2);
});

test('whole-word does NOT match C++ inside a larger identifier', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1,2 @@
+see C++builder tool
+and C++17 too`;
  // Both are C++ glued to trailing word chars, so not whole words.
  const findings = scanDiff(diff, customMatchers(['C++']));
  assert.strictEqual(findings.length, 0);
});

test('whole-word matches tokens that start with a non-word char (.NET)', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+migrated to .NET 8 today`;
  const findings = scanDiff(diff, customMatchers(['.NET']));
  assert.strictEqual(findings.length, 1);
});

test('whole-word matches C# as a standalone token', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+wrote some C# code`;
  const findings = scanDiff(diff, customMatchers(['C#']));
  assert.strictEqual(findings.length, 1);
});

test('whole-word matches accented words (café)', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+grabbed a café nearby`;
  const findings = scanDiff(diff, customMatchers(['café']));
  assert.strictEqual(findings.length, 1);
});

// --------------------------------------------------------------------------
// case-insensitive dedupe of word variants
// --------------------------------------------------------------------------

test('case-insensitive list counts one physical occurrence once (Google,google)', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1 @@
+I love Google search`;
  const findings = scanDiff(diff, customMatchers(['Google', 'google']));
  assert.strictEqual(findings.length, 1);
});

test('case-sensitive list keeps distinct-case variants as separate matchers', () => {
  const diff = `--- a/f.txt
+++ b/f.txt
@@ -0,0 +1,2 @@
+Google and google both appear`;
  const findings = scanDiff(diff, customMatchers(['Google', 'google'], { caseSensitive: true }));
  // Case-sensitive: "Google" matcher hits once, "google" matcher hits once.
  assert.strictEqual(findings.length, 2);
});
