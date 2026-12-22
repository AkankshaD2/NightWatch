
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import { EvidenceJournal } from "../src/evidence.js";
import type { EvidenceEvent } from "../src/evidence.js";
import { PILOT_ISSUE, PROJECT } from "../src/config.js";
import { TaskLedger, stableTaskId } from "../src/ledger.js";
import { filteredProcessEnvironment } from "../src/process.js";
import { evaluateIssueEligibility, choosePilotIssue } from "../src/policy.js";
import { parseSonarIssue, SonarApiError, SonarCloudClient } from "../src/sonarqube.js";
import type { SonarIssue } from "../src/sonarqube.js";
import {
  TirionWorker,
  parseTirionOAuthProfileStatus,
  parseTirionStructuredResult
} from "../src/tirion-worker.js";
import type { VerificationReport } from "../src/verification.js";
import {
  LocalTestSuiteRunner,
  QualityVerifier,
  publishCandidate
} from "../src/verification.js";
import type { TestSuiteRunner } from "../src/verification.js";

async function withTempDirectory(
  operation: (directory: string) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "nightwatch-test-"));

  try {
    await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function rawIssue(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    key: PILOT_ISSUE.key,
    rule: PILOT_ISSUE.rule,
    component: `${PROJECT.key}:${PILOT_ISSUE.file}`,
    line: PILOT_ISSUE.reportedLine,
    type: "CODE_SMELL",
    severity: "MINOR",
    status: "OPEN",
    impacts: [
      { softwareQuality: "RELIABILITY", severity: "MEDIUM" },
      { softwareQuality: "MAINTAINABILITY", severity: "LOW" }
    ],
    ...overrides
  };
}

function sonarPage(
  collection: string,
  items: readonly unknown[],
  pageIndex = 1,
  total = items.length,
  pageSize = 100
): Response {
  return new Response(
    JSON.stringify({
      [collection]: items,
      paging: { pageIndex, pageSize, total }
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" }
    }
  );
}

function makeSonarClient(
  fetchImpl: typeof fetch,
  pageSize = 100,
  timeoutMs = 100
): SonarCloudClient {
  return new SonarCloudClient({
    projectKey: PROJECT.key,
    organization: PROJECT.organization,
    baseUrl: "https://sonar.test/api",
    fetchImpl,
    pageSize,
    timeoutMs
  });
}

function validIssue(): SonarIssue {
  return parseSonarIssue(rawIssue(), PROJECT.key);
}

const fakeTirionScript = fileURLToPath(
  new URL("./fixtures/fake-tirion.mjs", import.meta.url)
);

function fakeWorker(
  mode: string,
  timeoutMs = 5_000
): TirionWorker {
  return new TirionWorker({
    buildProviderProfile: "codex-test-profile",
    timeoutMs,
    oauthProfileVerifier: {
      isCodexOAuthProfile: async () => true
    },
    commandFactory: () => ({
      executable: process.execPath,
      args: [fakeTirionScript, mode]
    })
  });
}

test("Sonar issue parsing normalizes file, project, impact, and state", () => {
  const issue = parseSonarIssue(
    rawIssue({
      component: `${PROJECT.key}:./templates\\index.html`
    }),
    PROJECT.key
  );

  assert.equal(issue.filePath, PILOT_ISSUE.file);
  assert.equal(issue.projectKey, PROJECT.key);
  assert.equal(issue.ruleKey, PILOT_ISSUE.rule);
  assert.equal(issue.type, "CODE_SMELL");
  assert.deepEqual(
    issue.softwareQualities,
    ["RELIABILITY", "MAINTAINABILITY"]
  );
  assert.equal(issue.status, "OPEN");
  assert.equal(issue.line, PILOT_ISSUE.reportedLine);

  assert.throws(
    () =>
      parseSonarIssue(
        rawIssue({
          component: "some-other-project:file.js"
        }),
        PROJECT.key
      ),
    SonarApiError
  );

  assert.throws(
    () => parseSonarIssue(rawIssue({ impacts: "bad" }), PROJECT.key),
    /impacts must be an array/
  );

  assert.equal(parseSonarIssue(rawIssue(), PROJECT.key).line, 415);
});

test("Sonar client reads real-shaped issue and hotspot pages until pagination completes", async () => {
  const issueRecords = [
    rawIssue(),
    rawIssue({
      key: "issue-two",
      component: `${PROJECT.key}:src/two.js`,
      type: "CODE_SMELL",
      impacts: [{ softwareQuality: "MAINTAINABILITY" }]
    }),
    rawIssue({
      key: "issue-three",
      component: `${PROJECT.key}:src/three.js`,
      type: "CODE_SMELL",
      impacts: [{ softwareQuality: "MAINTAINABILITY" }]
    })
  ];

  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString()
    );

    const pageIndex = Number(url.searchParams.get("p"));

    if (url.pathname === "/api/issues/search") {
      const pageItems =
        pageIndex === 1
          ? issueRecords.slice(0, 2)
          : issueRecords.slice(2);

      return sonarPage(
        "issues",
        pageItems,
        pageIndex,
        issueRecords.length,
        2
      );
    }

    if (url.pathname === "/api/hotspots/search") {
      return sonarPage("hotspots", [], pageIndex, 0, 2);
    }

    throw new Error(`unexpected test URL ${url.pathname}`);
  };

  const findings = await makeSonarClient(fetchImpl, 2).fetchProjectFindings();

  assert.equal(findings.projectKey, PROJECT.key);
  assert.equal(findings.issues.length, 3);
  assert.deepEqual(
    findings.issues.map((issue) => issue.key),
    [PILOT_ISSUE.key, "issue-two", "issue-three"]
  );
  assert.deepEqual(findings.hotspots, []);
});

test("Sonar issue-key lookup can read the resolved issue on the requested branch", async () => {
  let resolvedRequests = 0;

  const client = makeSonarClient(async (input) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString()
    );

    assert.equal(
      url.searchParams.get("branch"),
      "feat/nightwatch-test"
    );

    if (url.searchParams.get("resolved") === "true") {
      resolvedRequests += 1;

      return sonarPage("issues", [
        rawIssue({
          status: "RESOLVED",
          resolution: "FIXED"
        })
      ]);
    }

    return sonarPage("issues", [], 1, 0);
  });

  const issue = await client.fetchIssueByKey(
    PILOT_ISSUE.key,
    "feat/nightwatch-test"
  );

  assert.equal(resolvedRequests, 1);
  assert.equal(issue?.resolution, "FIXED");
  assert.equal(issue?.status, "RESOLVED");
});

test("Sonar client treats empty pages as empty, and maps HTTP, network, timeout, and invalid paging failures", async () => {
  const emptyFetch: typeof fetch = async (input) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString()
    );

    return sonarPage(
      url.pathname.endsWith("issues/search") ? "issues" : "hotspots",
      [],
      1,
      0,
      100
    );
  };

  const empty = await makeSonarClient(emptyFetch).fetchProjectFindings();

  assert.deepEqual(empty.issues, []);
  assert.deepEqual(empty.hotspots, []);

  const httpFailure = makeSonarClient(
    async () => new Response("{}", { status: 403 })
  );

  await assert.rejects(
    httpFailure.fetchProjectFindings(),
    (error: unknown) =>
      error instanceof SonarApiError &&
      error.kind === "http" &&
      error.statusCode === 403
  );

  const networkFailure = makeSonarClient(async () => {
    throw new Error("network down");
  });

  await assert.rejects(
    networkFailure.fetchProjectFindings(),
    (error: unknown) =>
      error instanceof SonarApiError && error.kind === "network"
  );

  const timeoutFetch: typeof fetch = async (_input, init) =>
    await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true }
      );
    });

  await assert.rejects(
    makeSonarClient(timeoutFetch, 100, 5).fetchProjectFindings(),
    (error: unknown) =>
      error instanceof SonarApiError && error.kind === "timeout"
  );

  const invalidPaging: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        issues: [],
        paging: {
          pageIndex: 2,
          pageSize: 100,
          total: 0
        }
      }),
      { status: 200 }
    );

  await assert.rejects(
    makeSonarClient(invalidPaging).fetchProjectFindings(),
    (error: unknown) =>
      error instanceof SonarApiError &&
      error.kind === "invalid_response"
  );
});

test("eligibility denies security and reliability except the exact one-time pilot scope", () => {
  const issue = validIssue();

  assert.deepEqual(evaluateIssueEligibility(issue, []), {
    issueKey: PILOT_ISSUE.key,
    eligible: true,
    reason: "eligible_pilot_exception"
  });

  const otherReliability = {
    ...issue,
    key: "other-issue"
  };

  assert.equal(
    evaluateIssueEligibility(otherReliability, []).reason,
    "outside_pilot_scope"
  );

  const wrongRule = {
    ...issue,
    ruleKey: "javascript:S9999"
  };

  assert.equal(
    evaluateIssueEligibility(wrongRule, []).reason,
    "outside_pilot_scope"
  );

  const wrongFile = {
    ...issue,
    filePath: "src/other.html"
  };

  assert.equal(
    evaluateIssueEligibility(wrongFile, []).reason,
    "outside_pilot_scope"
  );

  const nonReliabilityWrongRule = {
    ...issue,
    ruleKey: "javascript:S9999",
    softwareQualities: ["MAINTAINABILITY"]
  };

  assert.equal(
    evaluateIssueEligibility(nonReliabilityWrongRule, []).reason,
    "outside_pilot_scope"
  );

  const nonReliabilityWrongFile = {
    ...issue,
    filePath: "src/other.html",
    softwareQualities: ["MAINTAINABILITY"]
  };

  assert.equal(
    evaluateIssueEligibility(nonReliabilityWrongFile, []).reason,
    "outside_pilot_scope"
  );

  const nonReliabilityPilot = {
    ...issue,
    softwareQualities: ["MAINTAINABILITY"]
  };

  assert.deepEqual(
    evaluateIssueEligibility(nonReliabilityPilot, []),
    {
      issueKey: PILOT_ISSUE.key,
      eligible: true,
      reason: "eligible_non_reliability"
    }
  );

  const vulnerability = {
    ...issue,
    type: "VULNERABILITY" as const,
    softwareQualities: ["SECURITY"]
  };

  assert.equal(
    evaluateIssueEligibility(vulnerability, []).reason,
    "security_vulnerability"
  );

  assert.equal(
    evaluateIssueEligibility(issue, [
      {
        key: issue.key,
        projectKey: PROJECT.key
      }
    ]).reason,
    "security_hotspot"
  );

  assert.equal(
    evaluateIssueEligibility(
      {
        ...issue,
        status: "CLOSED",
        resolution: "FIXED"
      },
      []
    ).eligible,
    false
  );

  assert.equal(
    choosePilotIssue([{ ...issue, key: "unrelated" }], []),
    null
  );

  assert.equal(
    evaluateIssueEligibility(
      { ...issue, projectKey: "another-project" },
      []
    ).reason,
    "wrong_project"
  );
});

test("task IDs are stable and atomic ledger claims prevent duplicate execution", async () => {
  await withTempDirectory(async (directory) => {
    const storePath = join(directory, "workflow-runs.json");

    const firstLedger = new TaskLedger(
      new FileWorkflowRunStore(storePath)
    );

    const secondLedger = new TaskLedger(
      new FileWorkflowRunStore(storePath)
    );

    const issue = validIssue();

    const first = await firstLedger.createOrGet(issue);
    const duplicate = await secondLedger.createOrGet(issue);

    assert.equal(first.created, true);
    assert.equal(duplicate.created, false);
    assert.equal(first.record.taskId, duplicate.record.taskId);

    assert.equal(
      first.record.taskId,
      stableTaskId(PROJECT.key, issue.key, issue.ruleKey)
    );

    await assert.rejects(
      firstLedger.start(first.record.taskId, false),
      /explicit workflow approval/
    );

    const starts = await Promise.all([
      firstLedger.start(first.record.taskId, true),
      secondLedger.start(first.record.taskId, true)
    ]);

    assert.equal(
      starts.filter((result) => result.changed).length,
      1
    );

    assert.ok(
      starts.every((result) => result.record.state === "running")
    );

    const delegated = await firstLedger.recordWorkerResult(
      first.record.taskId,
      {
        status: "completed",
        exitCode: 0,
        succeeded: true
      }
    );

    assert.equal(delegated.record.state, "delegated");

    const unverified = await secondLedger.recordVerification(
      first.record.taskId,
      false,
      "a".repeat(40)
    );

    assert.equal(
      unverified.record.state,
      "needs_reconciliation"
    );
  });
});

test("task reconciliation requires a stopped worker and an explicit no-side-effects review before retry", async () => {
  await withTempDirectory(async (directory) => {
    const ledger = new TaskLedger(
      new FileWorkflowRunStore(
        join(directory, "workflow-runs.json")
      )
    );

    const issue = {
      ...validIssue(),
      key: "separate-ledger-test"
    };

    const task = await ledger.createOrGet(issue);

    await ledger.start(task.record.taskId, true);

    await assert.rejects(
      ledger.reconcileInterrupted(task.record.taskId, false),
      /confirmation/
    );

    const reconciled = await ledger.reconcileInterrupted(
      task.record.taskId,
      true
    );

    assert.equal(
      reconciled.record.state,
      "needs_reconciliation"
    );

    await assert.rejects(
      ledger.requeueAfterReview(task.record.taskId, false),
      /explicit review/
    );

    const requeued = await ledger.requeueAfterReview(
      task.record.taskId,
      true
    );

    assert.equal(requeued.record.state, "pending");
  });
});

test("Tirion wrapper accepts structured success and rejects failed or malformed child results", async () => {
  await withTempDirectory(async (directory) => {
    const issue = validIssue();
    const request = {
      checkoutPath: directory,
      issue
    };

    const success = await fakeWorker("success").run(request);

    assert.equal(success.status, "completed");
    assert.equal(success.exitClassification, "success");
    assert.equal(success.outcomeStatus, "completed");

    const failure = await fakeWorker("failure").run(request);

    assert.equal(failure.status, "failed");
    assert.equal(failure.exitCode, 2);

    const invalid = await fakeWorker("invalid").run(request);

    assert.equal(invalid.status, "invalid_result");

    assert.throws(
      () => parseTirionStructuredResult("{}"),
      /supported schema/
    );
  });
});

test("Tirion wrapper uses the documented headless flags and refuses unverified profiles", async () => {
  let capturedArgs: readonly string[] = [];
  let workerLaunches = 0;

  const worker = new TirionWorker({
    buildProviderProfile: "codex-test-profile",
    oauthProfileVerifier: {
      isCodexOAuthProfile: async () => true
    },
    processRunner: async (_executable, args, options) => {
      workerLaunches += 1;
      capturedArgs = args;

      assert.match(options.input ?? "", /javascript:S7773/);

      return {
        status: "completed",
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          schema_version: 1,
          outcome: { status: "completed" },
          exit_code: 0,
          exit_classification: "success"
        }),
        stderr: "",
        durationMs: 1
      };
    }
  });

  const result = await worker.run({
    checkoutPath: "C:/test-checkout",
    issue: validIssue()
  });

  assert.equal(result.status, "completed");
  assert.ok(capturedArgs.includes("--build-provider-profile"));
  assert.ok(capturedArgs.includes("codex-test-profile"));
  assert.ok(capturedArgs.includes("result-json"));
  assert.ok(capturedArgs.includes("fail-on-ask"));
  assert.ok(capturedArgs.includes("--timeout"));
  assert.equal(workerLaunches, 1);

  let refusedLaunches = 0;

  const refused = new TirionWorker({
    buildProviderProfile: "api-key-profile",
    oauthProfileVerifier: {
      isCodexOAuthProfile: async () => false
    },
    commandFactory: () => {
      refusedLaunches += 1;

      return {
        executable: process.execPath,
        args: [fakeTirionScript, "success"]
      };
    }
  });

  assert.equal(
    (
      await refused.run({
        checkoutPath: "C:/test-checkout",
        issue: validIssue()
      })
    ).status,
    "provider_unverified"
  );

  assert.equal(refusedLaunches, 0);
});

test("Tirion only accepts an explicitly verified Codex OAuth provider profile", () => {
  const oauthStatus = JSON.stringify({
    schema: 1,
    command: "auth.status",
    data: {
      statuses: [
        {
          provider: "codex-test-profile",
          section: "openai_codex",
          profile: "codex-test-profile",
          effective_source: "oauth",
          oauth: true,
          oauth_configured: true,
          oauth_token: {
            plan_type: "subscription"
          }
        }
      ]
    }
  });

  assert.equal(
    parseTirionOAuthProfileStatus(
      oauthStatus,
      "codex-test-profile"
    ),
    true
  );

  assert.equal(
    parseTirionOAuthProfileStatus(
      oauthStatus.replace(
        '"effective_source":"oauth"',
        '"effective_source":"json_env"'
      ),
      "codex-test-profile"
    ),
    false
  );

  assert.equal(
    parseTirionOAuthProfileStatus("{}", "codex-test-profile"),
    false
  );
});

test("Tirion child timeout and environment filtering fail closed", async () => {
  await withTempDirectory(async (directory) => {
    const timeout = await fakeWorker("slow", 50).run({
      checkoutPath: directory,
      issue: validIssue()
    });

    assert.equal(timeout.status, "timeout");

    const filtered = filteredProcessEnvironment({
      PATH: "safe-path",
      SONAR_TOKEN: "not-forwarded",
      SONARQUBE_TOKEN: "not-forwarded",
      GITHUB_TOKEN: "not-forwarded",
      GH_TOKEN: "not-forwarded",
      OTHER_SECRET: "not-forwarded"
    });

    assert.deepEqual(filtered, {
      PATH: "safe-path"
    });
  });
});

function verifierFor(options: {
  readonly branchGate?: "OK" | "ERROR" | "WARN" | "NONE" | "UNKNOWN";
  readonly pullRequestGate?: "OK" | "ERROR" | "WARN" | "NONE" | "UNKNOWN";
  readonly revision?: string;
  readonly candidateDate?: string;
  readonly baselineDate?: string;
  readonly testStatus?: "passed" | "failed" | "not_configured";
  readonly checkoutStatus?: "matched" | "dirty";
  readonly issueClosure?: "fixed" | "open";
} = {}): QualityVerifier {
  const commitSha = "a".repeat(40);

  const sonar = {
    fetchLatestAnalysis: async () => ({
      key: "candidate-analysis",
      date: options.candidateDate ?? "2026-04-02T00:00:00Z",
      revision: options.revision ?? commitSha
    }),

    fetchQualityGate: async (
      target: { branch?: string; pullRequest?: string }
    ) => ({
      status: target.pullRequest
        ? options.pullRequestGate ?? "OK"
        : options.branchGate ?? "OK"
    }),

    fetchIssueByKey: async () =>
      options.issueClosure === "open"
        ? validIssue()
        : {
            ...validIssue(),
            status: "RESOLVED",
            resolution: "FIXED"
          }
  } as unknown as SonarCloudClient;

  const runner: TestSuiteRunner = {
    run: async (_checkoutPath, plan) => ({
      status: plan
        ? options.testStatus ?? "passed"
        : "not_configured",
      command: plan?.command,
      exitCode: plan
        ? options.testStatus === "failed"
          ? 1
          : 0
        : null,
      durationMs: 1
    })
  };

  return new QualityVerifier(sonar, runner, {
    read: async (_checkoutPath, branch, candidateCommit) => ({
      status: options.checkoutStatus ?? "matched",
      branch,
      commitSha: candidateCommit,
      workingTreeClean: options.checkoutStatus !== "dirty"
    })
  });
}

function verificationRequest(pullRequestKey?: string) {
  return {
    projectKey: PROJECT.key,
    issueKey: PILOT_ISSUE.key,
    branch: "feat/nightwatch-test",
    commitSha: "a".repeat(40),
    checkoutPath: "C:/test-checkout",
    testPlan: {
      command: "pytest",
      args: ["tests"]
    },
    baselineAnalysis: {
      key: "baseline",
      date: "2026-04-01T00:00:00Z",
      revision: "b".repeat(40)
    },
    ...(pullRequestKey === undefined
      ? {}
      : { pullRequestKey })
  };
}

test("local test runner reports command failure and timeout without a shell", async () => {
  await withTempDirectory(async (directory) => {
    const runner = new LocalTestSuiteRunner();

    const failed = await runner.run(directory, {
      command: process.execPath,
      args: [fakeTirionScript, "failure"]
    });

    assert.equal(failed.status, "failed");
    assert.equal(failed.exitCode, 2);

    const timedOut = await runner.run(directory, {
      command: process.execPath,
      args: [fakeTirionScript, "slow"],
      timeoutMs: 50
    });

    assert.equal(timedOut.status, "timeout");
  });
});

test("quality verifier requires tests, a newer analysis for the candidate commit, and a computed passing gate", async () => {
  const report = await verifierFor().verify(verificationRequest());

  assert.equal(report.passed, true);
  assert.equal(report.analysis.status, "fresh");
  assert.equal(report.branchQualityGate, "OK");
  assert.equal(report.pullRequestQualityGate, "NOT_CHECKED");
  assert.equal(report.originalIssueClosure.status, "fixed");
  assert.equal(report.checkout.status, "matched");

  const noGate = await verifierFor({
    branchGate: "NONE"
  }).verify(verificationRequest());

  assert.equal(noGate.passed, false);
  assert.equal(noGate.branchQualityGate, "NONE");

  const stale = await verifierFor({
    candidateDate: "2026-03-31T00:00:00Z"
  }).verify(verificationRequest());

  assert.equal(stale.passed, false);
  assert.equal(stale.analysis.status, "stale");

  const wrongRevision = await verifierFor({
    revision: "c".repeat(40)
  }).verify(verificationRequest());

  assert.equal(wrongRevision.passed, false);
  assert.equal(
    wrongRevision.analysis.status,
    "revision_mismatch"
  );

  const noTests = await verifierFor().verify({
    ...verificationRequest(),
    testPlan: undefined
  });

  assert.equal(noTests.passed, false);
  assert.equal(noTests.tests.status, "not_configured");

  const dirtyCheckout = await verifierFor({
    checkoutStatus: "dirty"
  }).verify(verificationRequest());

  assert.equal(dirtyCheckout.passed, false);
  assert.equal(dirtyCheckout.checkout.status, "dirty");

  const openIssue = await verifierFor({
    issueClosure: "open"
  }).verify(verificationRequest());

  assert.equal(openIssue.passed, false);
  assert.equal(openIssue.branchQualityGate, "OK");
  assert.equal(openIssue.originalIssueClosure.status, "open");
});

test("pull-request Quality Gate and original-issue closure remain distinct verification facts", async () => {
  const report = await verifierFor({
    pullRequestGate: "ERROR"
  }).verify(verificationRequest("123"));

  assert.equal(report.passed, false);
  assert.equal(report.branchQualityGate, "OK");
  assert.equal(report.pullRequestQualityGate, "ERROR");
  assert.equal(report.originalIssueClosure.status, "fixed");
});

test("failed verification prevents PR publication", async () => {
  let publishCalls = 0;

  const publisher = {
    publish: async () => {
      publishCalls += 1;
      return {
        pullRequestKey: "123"
      };
    }
  };

  const failedReport = {
    ...await verifierFor({
      branchGate: "ERROR"
    }).verify(verificationRequest()),
    passed: false
  } as VerificationReport;

  const blocked = await publishCandidate(
    failedReport,
    publisher
  );

  assert.deepEqual(blocked, {
    status: "blocked",
    reason: "verification_failed"
  });

  assert.equal(publishCalls, 0);
});

test("evidence journal drops unapproved fields and refuses reports without evidence", async () => {
  await withTempDirectory(async (directory) => {
    const journalPath = join(directory, "evidence.jsonl");
    const journal = new EvidenceJournal(journalPath);

    await assert.rejects(
      journal.writeMorningReport(join(directory, "empty.md")),
      /no execution evidence/
    );

    const event = {
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      kind: "verification",
      projectKey: PROJECT.key,
      status: "failed",
      issueKey: PILOT_ISSUE.key,
      taskId: stableTaskId(
        PROJECT.key,
        PILOT_ISSUE.key,
        PILOT_ISSUE.rule
      ),
      commitSha: "a".repeat(40),
      verification: {
        passed: false,
        testsStatus: "failed",
        analysisStatus: "unavailable",
        branchQualityGate: "UNKNOWN",
        pullRequestQualityGate: "NOT_CHECKED",
        originalIssueClosure: "unknown",
        checkoutStatus: "dirty"
      },
      rawOutput: "must-not-be-persisted"
    } as unknown as EvidenceEvent;

    await journal.append(event);

    const savedText = await readFile(journalPath, "utf8");

    assert.equal(
      savedText.includes("must-not-be-persisted"),
      false
    );

    const readBack = await journal.read();

    assert.equal(readBack.length, 1);
    assert.equal("rawOutput" in readBack[0], false);

    const reportPath = join(directory, "morning.md");

    await journal.writeMorningReport(reportPath);

    const report = await readFile(reportPath, "utf8");

    assert.match(report, /branch gate=UNKNOWN/);
    assert.match(report, /original issue=unknown/);
    assert.match(report, /checkout=dirty/);
    assert.match(report, /verified=false/);
  });
});

import { monitorOnce } from "../src/monitor.js";

test("monitor records a Sonar snapshot and detects changes across scans", async () => {
  await withTempDirectory(async (directory) => {
    let issueCount = 1;

    const sonar = {
      fetchProjectFindings: async () => ({
        projectKey: "AkankshaD2_NightWatch",
        issues: Array.from({ length: issueCount }, (_, index) => ({
          key: `issue-${index}`,
          type: "BUG",
          status: "OPEN",
          severity: "MAJOR"
        })),
        hotspots: []
      }),
      fetchLatestAnalysis: async () => ({
        key: "analysis-1",
        date: "2026-12-22T13:26:32+0000"
      }),
      fetchQualityGate: async () => ({ status: "OK" })
    };

    const journal = join(directory, "monitor.jsonl");

    const first = await monitorOnce(sonar as never, journal);
    assert.equal(first.status, "success");
    assert.equal(first.snapshot?.issues, 1);
    assert.equal(first.snapshot?.openIssues, 1);

    issueCount = 2;
    const second = await monitorOnce(sonar as never, journal);

    assert.equal(second.status, "success");
    assert.equal(second.changes?.issues, 1);
    assert.equal(second.changes?.openIssues, 1);

    const lines = (await readFile(journal, "utf8"))
      .trim()
      .split("\n");

    assert.equal(lines.length, 2);
  });
});

test("monitor records failed Sonar scans without fabricating a snapshot", async () => {
  await withTempDirectory(async (directory) => {
    const sonar = {
      fetchProjectFindings: async () => {
        throw new Error("Sonar unavailable");
      },
      fetchLatestAnalysis: async () => null,
      fetchQualityGate: async () => ({ status: "OK" })
    };

    const journal = join(directory, "monitor.jsonl");
    const result = await monitorOnce(sonar as never, journal);

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /Sonar unavailable/);
    assert.equal(result.snapshot, undefined);

    const saved = JSON.parse(await readFile(journal, "utf8")) as {
      status: string;
    };
    assert.equal(saved.status, "failed");
  });
});
 import {
  loadMonitorSession,
  saveMonitorSession
} from "../src/monitor.js";

test("monitor session state survives save and reload", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "monitor-session.json");

    const session = {
      schemaVersion: 1 as const,
      sessionId: "test-session-1",
      startedAt: "2026-12-22T14:00:00.000Z",
      scheduledEndAt: "2026-12-22T20:00:00.000Z",
      status: "running" as const,
      lastHeartbeatAt: "2026-12-22T14:10:00.000Z"
    };

    await saveMonitorSession(path, session);

    const restored = await loadMonitorSession(path);

    assert.deepEqual(restored, session);
  });
});

test("monitor session loader rejects malformed state", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "monitor-session.json");

    await writeFile(path, JSON.stringify({
      schemaVersion: 1,
      sessionId: "broken"
    }));

    await assert.rejects(
      loadMonitorSession(path),
      /Invalid monitor session state/
    );
  });
});
import { runMonitoringSession } from "../src/monitor.js";

test("monitor resumes an existing session without resetting its deadline", async () => {
  await withTempDirectory(async (directory) => {
    const journal = join(directory, "monitor.jsonl");
    const sessionPath = join(directory, "monitor-session.json");

    const originalSession = {
      schemaVersion: 1 as const,
      sessionId: "recovery-test-session",
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      scheduledEndAt: new Date(Date.now() + 250).toISOString(),
      status: "running" as const,
      lastHeartbeatAt: new Date(Date.now() - 30_000).toISOString()
    };

    await saveMonitorSession(sessionPath, originalSession);

    let scans = 0;
    const sonar = {
      fetchProjectFindings: async () => {
        scans += 1;
        return {
          projectKey: "AkankshaD2_NightWatch",
          issues: [],
          hotspots: []
        };
      },
      fetchLatestAnalysis: async () => ({
        key: "recovery-analysis",
        date: new Date().toISOString()
      }),
      fetchQualityGate: async () => ({ status: "OK" })
    };

    const restored = await runMonitoringSession(
      sonar as never,
      journal,
      { sessionPath, intervalMs: 50 }
    );

    assert.equal(restored.sessionId, originalSession.sessionId);
    assert.equal(restored.startedAt, originalSession.startedAt);
    assert.equal(restored.scheduledEndAt, originalSession.scheduledEndAt);
    assert.ok(scans >= 1);
    assert.equal(restored.status, "completed");
  });
});
