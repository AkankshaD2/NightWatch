# 🌙 NightWatch

\<h3 align="center">LET THE AGENT WORK. LET EVIDENCE DECIDE.\</h3>

\<p align="center">
&#x20; \<strong>Your codebase never sleeps. Your AI agent shouldn't work without guardrails.\</strong>
\</p>

\<p align="center">
&#x20; An AI-powered repository maintenance pilot that combines \<strong>Future AGI Omega\</strong>, \<strong>SonarQube Cloud\</strong>, and \<strong>Tirion\</strong> to explore safer, approval-driven code repair.
\</p>

\<p align="center">
&#x20; \<a href="[https://github.com/AkankshaD2/NightWatch](https://github.com/AkankshaD2/NightWatch)">GitHub Repository\</a>
&#x20; ·
&#x20; \<a href="NIGHTWATCH.md">Operations Guide\</a>
&#x20; ·
&#x20; \<a href="RUN_LOG.md">Validation Run Log\</a>
\</p>

---

## ⚡ The problem

AI can write code. But should it be allowed to change your repository, decide its own work is correct, and move on?

A code-quality issue is more than a line of code to edit. A responsible repair needs to answer:

- Is this issue actually eligible for automated repair?
- Has a human authorized the change?
- Did the worker stay within its boundaries?
- Did the tests pass?
- Does fresh analysis confirm the result?
- Can we prove the original issue was resolved?

**A code change is an attempt. Evidence is proof.**

## 🌌 Meet NightWatch

NightWatch is a safety-first repository maintenance agent built around one principle:

> Never confuse autonomous execution with autonomous trust.

It connects issue discovery, policy enforcement, human approval, controlled worker execution, and independent verification into one durable workflow.

Instead of optimizing for the number of changes an agent makes, NightWatch prioritizes the quality of the decisions it makes.

## 🎯 The NightWatch workflow

```mermaid
flowchart TD
    A["🌐 SonarQube Cloud<br/>Discover an issue"] --> B["🛡️ Policy Engine<br/>Check project and issue eligibility"]
    B --> C{"Eligible?"}
    C -->|No| X["⛔ Reject safely"]
    C -->|Yes| D["📋 Task Ledger<br/>Create durable task"]
    D --> E["🧠 Omega Workflow<br/>Persist execution state"]
    E --> F["🙋 Human Approval"]
    F -->|Not approved| W["⏸️ Wait"]
    F -->|Approved| G["⚙️ Tirion Worker<br/>Attempt controlled repair"]
    G --> H["🔬 Independent Verification"]
    H --> I{"All required evidence present?"}
    I -->|Yes| J["✅ VERIFIED"]
    I -->|No| K["⚠️ NEEDS RECONCILIATION"]
```

### Six stages. One rule: prove it.

| Stage              | What happens                                                    |
| ------------------ | --------------------------------------------------------------- |
| **01 — Discover**  | Retrieve issue information from SonarQube Cloud.                |
| **02 — Decide**    | Apply strict project and issue eligibility policies.            |
| **03 — Authorize** | Pause for explicit human approval.                              |
| **04 — Execute**   | Delegate the approved attempt to the guarded Tirion worker.     |
| **05 — Verify**    | Check tests, checkout state, fresh analysis, and Quality Gates. |
| **06 — Report**    | Record the outcome with sanitized evidence.                     |

## 🛡️ Safety isn't an afterthought

Many agent demos focus on what an AI can do. NightWatch focuses on what an AI should be allowed to do.

\<details>
\<summary>\<strong>🔒 Policy-first execution\</strong>\</summary>

Only an exact, configured pilot issue can use the one-time exception. Security vulnerabilities and hotspots are excluded. Reliability findings are denied by default.

\</details>

\<details>
\<summary>\<strong>🙋 Human-in-the-loop approval\</strong>\</summary>

A human approval checkpoint stands between discovery and repair execution. Finding an issue does not automatically authorize changing code.

\</details>

\<details>
\<summary>\<strong>⚙️ Guarded worker execution\</strong>\</summary>

The Tirion wrapper checks the selected OAuth-based provider profile, applies execution constraints, uses structured results, and refuses unexpected interactive prompts.

\</details>

\<details>
\<summary>\<strong>🧠 Durable workflow state\</strong>\</summary>

Omega checkpoints and a persistent task ledger preserve execution state. Recovery paths avoid blindly repeating a delegated repair.

\</details>

\<details> \<summary>\<strong>🔬 Independent verification\</strong>\</summary>

A task cannot be marked verified merely because the worker exits successfully. Required test and SonarQube evidence must also be established.

\</details>

\<details> \<summary>\<strong>🚫 Fail-closed by design\</strong>\</summary>

Missing, stale, unknown, unavailable, or mismatched evidence does not count as success. An unresolved task stays unresolved.

\</details>

## 🔬 What does "verified" actually mean?

NightWatch applies multiple checks before accepting a repair:

| Verification gate   | Required evidence                              |
| ------------------- | ---------------------------------------------- |
| Target tests        | Configured tests pass                          |
| Checkout integrity  | Expected branch and commit match               |
| Fresh analysis      | Sonar analysis is newer than the baseline      |
| Revision integrity  | Analysis revision matches the candidate commit |
| Branch Quality Gate | Computed status is `OK`                        |
| Original issue      | Explicitly resolved as `FIXED`                 |
| PR Quality Gate     | `OK`, when a PR key is supplied                |

Unknown is not success. A passing test suite is not proof of issue resolution. A worker's success message is not independent verification.

## 🧰 Built with

| Technology           | Purpose                                        |
| -------------------- | ---------------------------------------------- |
| **Future AGI Omega** | Durable workflow orchestration and checkpoints |
| **SonarQube Cloud**  | Code-quality issue discovery and analysis      |
| **Tirion**           | Controlled AI worker execution                 |
| **TypeScript**       | Runtime, policies, and integrations            |
| **Node.js**          | Execution environment                          |

## 🏗️ Architecture at a glance

```text
NightWatch/
│
├── src/
│   ├── cli.ts              # Operator commands
│   ├── config.ts           # Fixed pilot configuration
│   ├── sonarqube.ts        # SonarQube Cloud integration
│   ├── policy.ts           # Eligibility and safety rules
│   ├── ledger.ts           # Persistent task state
│   ├── workflow.ts         # Approval and execution workflow
│   ├── runtime.ts          # Omega runtime and checkpoints
│   ├── tirion-worker.ts    # Guarded worker integration
│   ├── verification.ts     # Independent verification gates
│   ├── evidence.ts         # Sanitized evidence and reports
│   └── process.ts          # Process execution utilities
│
├── tests/                  # Offline automated tests
├── scripts/                # Validation utilities
├── .omega/                 # Omega framework configuration
│
├── NIGHTWATCH.md           # Pilot operations and safety guide
├── RUN_LOG.md              # Recorded validation results
├── README.md
└── package.json
```

## 🚀 Run NightWatch locally

### Prerequisites

- Node.js
- npm

### 1. Clone the repository

```bash
git clone https://github.com/AkankshaD2/NightWatch.git
cd NightWatch
```

### 2. Install dependencies

```bash
npm install
```

### 3. Run the validation suite

```bash
npm test
npm run typecheck
npm run validate
npm run framework
```

The offline workflow tests use Omega's Echo provider and a fake Tirion worker. They do not require live SonarQube credentials and do not perform a real AI repair.

For actual pilot operation, prerequisites, approval, recovery, and verification instructions, read [NIGHTWATCH.md](NIGHTWATCH.md) first.

## 📊 Engineering validation

\<sub>Recorded validation run · 21 December 2026\</sub>

| Check                 |                    Result |
| --------------------- | ------------------------: |
| Automated tests       |  **24 passed · 0 failed** |
| TypeScript typecheck  |                **Passed** |
| Omega validation      |              **0 issues** |
| Omega framework check | **0 errors · 0 warnings** |

These results validate the offline implementation and its tested safeguards. They are not evidence of a successful live repair.

See [RUN_LOG.md](RUN_LOG.md) for the full recorded run.

## ⚠️ Real-world pilot status

**Transparency matters more than a perfect-looking dashboard.**

NightWatch was exercised against a real Quizify-AI SonarQube Cloud issue.

The workflow reached the Tirion execution stage, but the worker failed with exit code `1`.

The task remains:

```text
workerStatus       = failed
verificationPassed = false
taskState          = needs_reconciliation
```

Fresh Sonar analysis was unavailable, and successful resolution of the original issue was not established.

No successful real repair or pull request is claimed.

This is an important distinction: the offline tests validate workflow behavior and safeguards, while the real pilot outcome remains unresolved.

## 🧭 Current scope and limitations

NightWatch is an intentionally narrow pilot, not yet a general-purpose autonomous maintenance platform.

- One configured SonarQube Cloud project and one exact pilot issue.
- No automatic commits, pushes, PR creation, or merging.
- Linux crash-recovery behavior is not yet validated.
- PR Quality Gate verification and publication are not demonstrated.
- The Windows worker environment does not enforce network isolation.

See [NIGHTWATCH.md](NIGHTWATCH.md) for the complete operational boundaries.

## 💡 What's next?

The longer-term direction for NightWatch is to explore:

- Safely expanding policy-driven issue eligibility.
- Stronger isolated worker execution.
- More complete crash-recovery validation.
- End-to-end verification against fresh SonarQube analyses.
- A broader repository maintenance workflow with explicit human control.

## 🌙 The philosophy

We don't need AI agents that simply make more changes.

We need agents that understand boundaries, preserve accountability, and know when they cannot prove their work.

**NightWatch doesn't just ask, "Can the agent fix it?"**

**It asks, "Can we trust the evidence that says it did?"**

---

\<p align="center">
&#x20; \<strong>Built for the WeMakeDevs × Sonar × Future AGI Night Shift Hackathon.\</strong>
&#x20; \<br/>
&#x20; \<sub>Autonomy with accountability. Automation with evidence.\</sub>
\</p>

\<p align="center">
&#x20; \<a href="[https://github.com/AkankshaD2/NightWatch](https://github.com/AkankshaD2/NightWatch)">Explore NightWatch on GitHub →\</a>
\</p>

Licensed under the [Apache License 2.0](LICENSE).
