# NightWatch pilot operations

NightWatch currently targets exactly one public SonarQube Cloud project and one pilot issue. It is not a multi-repository runner, dashboard, or PR publisher.

## Scope and policy

- Project key: `AkankshaD2_Quizify-AI` (organization `akankshad2`).
- Only the exact issue `AaKJs8_QLll5xRMmULIm`, rule `javascript:S7773`, file `templates/index.html`, can use the one-time pilot exception.
- Security vulnerabilities and hotspots are excluded. Reliability issues are denied by default. The eligibility decision uses only records returned by SonarQube Cloud.
- The live public issue lookup used during implementation returned this key/rule/file at line 415 with `CODE_SMELL` type and a `RELIABILITY` impact. This is observed API data, not a synthetic finding; future runs still re-query the API and fail closed if it is absent or changed.

## Before running a repair

1. Put the target repository on a dedicated feature branch yourself. NightWatch rejects `main`/`master`; it does not create, switch, commit, or push branches.
2. Ensure the checkout is clean and pass its full current commit hash. NightWatch checks the actual branch, `HEAD`, tracked changes, and untracked files before Tirion starts.
3. Identify the target repository's documented test command. NightWatch requires a configured test plan and only allows executables from `src/verification.ts`; arguments are passed directly without a shell.
4. Configure and choose a Tirion provider profile that uses OpenAI Codex OAuth. The worker calls the documented `tirion auth status <profile> --json` interface and proceeds only if the JSON confirms an `openai_codex` section, an OAuth token, and an effective OAuth source. Missing, unknown, API-key, or non-Codex profiles are refused. No SonarQube or GitHub token environment variable is forwarded to Tirion.
5. Use `--approve-repair` only when you are authorizing that exact repair attempt. The workflow also includes an Omega approval checkpoint.

Example shape (replace the test plan and commit hash with values verified for the target repository):

```powershell
npm start -- run --checkout "C:\path\to\Quizify-AI" --branch feat/nightwatch-pilot --commit FULL_COMMIT_SHA --test-command TEST_EXECUTABLE --test-args '["ARG1","ARG2"]' --tirion-profile CODEX_OAUTH_PROFILE --approve-repair
```

A first run without `--approve-repair` waits at the approval checkpoint. `--pull-request PR_KEY` only asks SonarQube Cloud for the Quality Gate of an existing PR; it never creates one.

## Task and recovery behavior

Task IDs are stable hashes of project, issue, and rule. Omega's atomic file-backed workflow store persists task states and prevents parallel duplicate starts. `.nightwatch/` contains the local workflow/ledger store, sanitized `evidence.jsonl`, and generated morning reports; it is ignored by Git.

A task that is already delegated or needs reconciliation takes the verification-only path on a later run, so Tirion is not launched a second time. An interrupted `running` task must first be reconciled only after the operator confirms the worker process stopped. Requeue requires a separate explicit confirmation that the previous worker had no side effects.

Tirion is instructed not to commit. Its edits make the checkout dirty, so that first verification will fail closed and no publisher runs. Review and commit approved changes on the feature branch yourself; after a fresh Sonar analysis appears for that commit, run NightWatch again with the new clean `HEAD`. Because the task is already delegated/reconciling, the next run verifies only and does not repeat the repair.

## Verification and evidence

A task is marked verified only when all of these are true:

- configured target tests pass;
- the actual checkout remains clean and matches the specified feature branch and commit;
- a Sonar analysis is newer than the captured baseline and its revision matches that commit;
- the branch Quality Gate is computed as `OK`;
- the original pilot issue is explicitly resolved as `FIXED` on the candidate branch; and
- if a PR key was supplied, its separate PR Quality Gate is computed as `OK`.

The report keeps branch Quality Gate, PR Quality Gate, and issue closure separate. Unknown, unavailable, stale, mismatched, or uncomputed results never count as success. JSONL records contain allowlisted task/issue/commit identifiers, tool exit classifications, and verification statuses, never raw process output, stderr, prompts, secrets, or checkout paths.

No real Quizify repair, PR, or Linux crash-recovery pass is claimed by the offline tests. A successful implementation check is not a successful repair; report a real repair only after actual target execution and fresh Sonar evidence.

## Offline checks

```powershell
npm test
npm run typecheck
```

Omega `EchoModelProvider` is retained for offline workflow/checkpoint tests. The Tirion process is replaced by a fake fixture in tests, and no SonarQube or GitHub credentials are required.

## API and license references

- [SonarQube Cloud Web API](https://docs.sonarsource.com/sonarqube-cloud/appendices/web-api)
- [Apache License, Version 2.0](https://www.apache.org/licenses/LICENSE-2.0.txt)
