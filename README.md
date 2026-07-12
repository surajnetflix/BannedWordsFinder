# Banned Words Finder

A tiny, dependency-free GitHub Action that **fails a pull request or push when a
banned word appears in the diff**. It only ever looks at the *added lines* of the
change — it does **not** scan the rest of the repository.

By default it looks for:

> `Nvidia`, `Tesla`, `Microsoft`, `Google`, `Anthropic`

## Usage

Create `.github/workflows/banned-words.yml` in your repo:

```yaml
name: Banned Words

on:
  pull_request:
  push:

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Check diff for banned words
        uses: surajnetflix/BannedWordsFinder@v1
```

That's it. No `actions/checkout` is required — the action reads the diff straight
from the GitHub REST API using the built-in `github.token`.

### What gets scanned

| Event | Diff that is checked |
| --- | --- |
| `pull_request` / `pull_request_target` | The full PR diff (base → head) |
| `push` (existing branch) | `before...after` compare diff |
| `push` (new branch / first push) | The diff of each pushed commit |
| Branch deletion, other events | Nothing (skipped) |

Only lines that the change **adds** are inspected. Removed lines and unchanged
context lines are ignored, so pre-existing occurrences never fail the build.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `banned-words` | `Nvidia,Tesla,Microsoft,Google,Anthropic` | Comma-separated words to flag. |
| `case-sensitive` | `false` | Match case-sensitively. |
| `whole-word` | `true` | Only match whole words (the word must not be glued to another letter/digit). Set `false` to match substrings. Works for words with symbols too, e.g. `C++`, `.NET`. |
| `fail-on-match` | `true` | Fail the job on a match. Set `false` to warn only. |
| `token` | `${{ github.token }}` | Token used to read the diff via the REST API. |

## Outputs

| Output | Description |
| --- | --- |
| `found` | `"true"` if at least one banned word was found. |
| `count` | Number of occurrences found. |

### Example: custom words, warn-only

```yaml
      - uses: surajnetflix/BannedWordsFinder@v1
        with:
          banned-words: 'foo,bar,secret'
          case-sensitive: 'true'
          fail-on-match: 'false'
```

### Example: use the outputs

```yaml
      - id: banned
        uses: surajnetflix/BannedWordsFinder@v1
        with:
          fail-on-match: 'false'
      - if: steps.banned.outputs.found == 'true'
        run: echo "Found ${{ steps.banned.outputs.count }} banned words!"
```

## How findings are reported

Each occurrence is emitted as a GitHub [workflow annotation](https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions#setting-an-error-message)
(`::error file=...,line=...::`), so it shows up inline on the PR's **Files
changed** tab, and a summary table is written to the job summary.

## Permissions

The default `github.token` can read diffs on public repos out of the box. For
private repos, ensure the job (or workflow) grants at least:

```yaml
permissions:
  contents: read
  pull-requests: read
```

## Development

```bash
npm test   # runs node --test (no dependencies)
```

The diff parser and matcher (`extractAddedLines`, `scanDiff`, …) are exported
from [`index.js`](index.js) and covered by [`test/index.test.js`](test/index.test.js).

## License

MIT
