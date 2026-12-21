# 🌙 NightWatch

### Let the agent work. Let evidence decide.

**What if an AI agent could maintain your codebase overnight — without being trusted blindly?**

Meet **NightWatch**: a safety-first repository maintenance agent that takes eligible SonarQube findings through a controlled repair workflow, with human approval and independent verification built in.

It doesn't just ask an AI to fix code and hope for the best.

It checks what is allowed, asks before acting, records what happened, and refuses to call a repair successful without evidence.

---

## ⚡ The idea

A code-quality issue appears in your repository.

Normally, someone has to investigate it, make a change, run tests, inspect the analysis, and decide whether the fix is safe.

NightWatch explores how an AI-powered workflow can help with that process — while keeping the important decisions under control.

<escape>
SonarQube finding
       ↓
   Policy check
       ↓
 Human approval
       ↓
  Tirion worker
       ↓
 Independent verification
       ↓
 VERIFIED ✓  or  NEEDS RECONCILIATION
</escape>

**No blind fixes. No silent failures. No fake success.**

## 🛡️ What makes NightWatch different?

<escape>
🔍  SELECTIVE, NOT RECKLESS
</escape>

Only explicitly eligible findings can enter the repair workflow. Security findings are excluded, and reliability findings are denied by default.

<escape>
🙋  HUMAN IN CONTROL
</escape>

An approval checkpoint stands between issue discovery and repair execution.

<escape>
🧠  BUILT TO RECOVER
</escape>

Omega checkpoints and a persistent task ledger help the workflow preserve task state and avoid blindly repeating delegated work.

<escape>
🧪  PROVE THE FIX
</escape>

Passing tests alone isn't enough. NightWatch also requires fresh SonarQube evidence and applicable Quality Gate checks.

<escape>
🚫  FAIL CLOSED
</escape>

If evidence is missing, stale, unknown, or inconsistent, the task does not become verified.

## 🔄 Under the hood

```mermaid
flowchart TD
    A["🔍 SonarQube Cloud"] --> B["Policy & Eligibility"]
    B --> C{"Allowed?"}
    C -->|No| D["Rejected"]
    C -->|Yes| E["Omega Workflow"]
    E --> F["🙋 Human Approval"]
    F -->|Approved| G["⚙️ Tirion Worker"]
    G --> H["🧪 Verification"]
    H --> I{"Evidence complete?"}
    I -->|Yes| J["✅ Verified"]
    I -->|No| K["⚠️ Needs Reconciliation"]
```

### The technology behind it

| Technology | Role |
|---|---|
| Future AGI Omega | Workflow orchestration and durable checkpoints |
| SonarQube Cloud | Code-quality issue discovery and analysis |
| Tirion | Controlled repair execution |
| TypeScript + Node.js | Runtime and integration logic |

## 🧪 Try it locally

**Requirements:** Node.js and npm.

```bash
git clone https://github.com/AkankshaD2/NightWatch.git
cd NightWatch
npm install
```

Run the offline validation suite:

```bash
npm test
npm run typecheck
npm run validate
npm run framework
```

The offline tests use Omega Echo for workflow execution and a fake Tirion worker. They validate workflow behavior and safeguards without performing a live repair.

For pilot configuration and operator instructions, see [NIGHTWATCH.md](NIGHTWATCH.md).

## 📊 What has been validated?

| Validation | Recorded result |
|---|---|
| Automated tests | 24 passed |
| TypeScript typecheck | Passed |
| Omega validation | 0 issues |
| Omega framework check | 0 errors, 0 warnings |

See [RUN_LOG.md](RUN_LOG.md) for the recorded validation run.

## ⚠️ An honest project status

The real Quizify-AI pilot reached the Tirion execution stage, but the worker failed with exit code 1.

NightWatch retained the task as `needs_reconciliation`. A fresh Sonar analysis and successful issue resolution were not established.

No successful real repair or pull request is claimed.

**Why include this?** Because a trustworthy maintenance agent must know the difference between attempting a fix and proving one.

## 🧩 Current boundaries

- One configured SonarQube Cloud project and one exact pilot issue.
- No automatic commits, pushes, pull-request creation, or merging.
- No demonstrated Linux crash-recovery pass.
- No demonstrated PR Quality Gate verification or publication.
- Windows worker execution does not provide enforced network isolation.

## 📁 Explore the code

| File | What to discover |
|---|---|
| `src/policy.ts` | What NightWatch is allowed to touch |
| `src/workflow.ts` | How the repair workflow is coordinated |
| `src/ledger.ts` | How task state is tracked |
| `src/tirion-worker.ts` | How the worker is invoked |
| `src/verification.ts` | How success is established |
| `src/evidence.ts` | How execution evidence is recorded |

## 🌌 The bigger vision

NightWatch explores a different approach to AI-assisted software maintenance:

**Autonomy should increase productivity, not remove accountability.**

The goal isn't an agent that changes the most code. It's an agent that knows when to act, when to stop, and what evidence it needs before claiming success.

---

**Built for the WeMakeDevs × Sonar × Future AGI Night Shift Hackathon.**

[Repository](https://github.com/AkankshaD2/NightWatch) · [Operations Guide](NIGHTWATCH.md) · [Run Log](RUN_LOG.md)

Licensed under Apache 2.0.
