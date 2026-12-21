# NightWatch

NightWatch is a fixed-project repository-maintenance pilot. See [NIGHTWATCH.md](NIGHTWATCH.md) for scope, safety gates, runtime commands, evidence, and recovery behavior. The workflow uses Omega's durable checkpoints, SonarQube Cloud's public API, and a guarded Tirion CLI worker.

## Install and check

```powershell
npm install
npm test
npm run typecheck
```

`npm test` exercises Sonar parsing and policy, duplicate-safe task state, the fake Tirion worker, verification gates, sanitized evidence, and Omega checkpoint/recovery. Tests use Omega Echo only for offline workflow execution; Echo does not classify or repair findings.

For pilot run commands and operator requirements, see [NIGHTWATCH.md](NIGHTWATCH.md).

## Runtime implementation

- `src/sonarqube.ts`: public SonarQube Cloud API client and response normalization.
- `src/policy.ts`: fixed project/issue eligibility with security and reliability deny-by-default.
- `src/ledger.ts`: stable task IDs and atomic Omega-backed task transitions.
- `src/tirion-worker.ts`: documented headless Tirion wrapper with OAuth-only profile verification, structured results, timeout, and fail-on-ask.
- `src/workflow.ts` and `src/runtime.ts`: checkpointed Omega workflow, explicit approval, verification-only recovery, and no configured PR publisher.
- `src/verification.ts` and `src/evidence.ts`: target-test and Sonar gates, sanitized JSONL, and an evidence-derived morning report.
- `LICENSE`: Apache License 2.0.

The static Omega scaffold remains available for framework validation. The executable maintenance path is implemented in TypeScript and covered by offline tests.

## Release

Needed only before you deploy, not to try the agent. Check what is still missing:

```bash
omega first-run status --json
omega framework check .omega/framework/my-night-shift/omega.framework.json --json
omega framework commands .omega/framework/my-night-shift/omega.framework.json --script
```

After a workflow run, an eval and a simulation, record their ids. Replace `trace_id`, `eval_id`, `simulation_id` and `release_id` with yours; never pass a credential as an id:

```bash
omega first-run evidence --workflow-run trace_id --eval-result eval_id --simulation-result simulation_id --release release_id --json
```

`omega first-run status` lists each deploy check and what is still missing.

## First Run Posture

Score: 71%

- Model Credential: ready. Set the model secret before switching from the echo model to a hosted one.
- Sandbox Posture: blocked for the generated Omega scaffold on Windows. NightWatch does not use unrestricted network mode; its offline workflow tests use Echo.
- Trace Path: ready. Run the workflow with streaming enabled and keep the emitted run id for review.
- Proof Gates: ready. Run eval, simulation, and workflow checks before release promotion.
- Release Packet: needs_review. Create a development release only after first-run evidence is captured and .omega/framework/my-night-shift/omega.framework.json passes.

## Generated Omega Sandbox Posture (not used by the NightWatch runtime)

`omega dev` and `omega run` work now. Only the agent's shell commands can't run on this host.

The remaining sandbox options below describe the generated Omega scaffold only. They are not required for the NightWatch vertical slice. Do not set paid provider keys or unrestricted network access for this pilot; tests use offline Echo and approved repairs require a guarded OAuth-only Tirion profile.

- **none**: the agent gets no shell commands at all. Fix: re-run `omega init --sandbox none --force`.
- **remote** (E2B or Daytona): runs the agent's shell commands in a remote sandbox from that provider, with full network; the agent's commands and the files they touch go to that provider. It needs an API key. Fix: in the shell you run `omega` from, read the key with the input hidden (paste it at the prompt and press Enter), then check it is set without showing it. In bash, type `read -rsp 'E2B_API_KEY: ' E2B_API_KEY && export E2B_API_KEY`, then `[ -n "$E2B_API_KEY" ] && echo 'E2B_API_KEY is set' || echo 'E2B_API_KEY is not set'`. In zsh, type `read -rs E2B_API_KEY'?E2B_API_KEY: ' && export E2B_API_KEY`, then `[ -n "$E2B_API_KEY" ] && echo 'E2B_API_KEY is set' || echo 'E2B_API_KEY is not set'`. In fish, type `read -s -x -P 'E2B_API_KEY: ' E2B_API_KEY`, then `test -n "$E2B_API_KEY"; and echo 'E2B_API_KEY is set'; or echo 'E2B_API_KEY is not set'`. In PowerShell 7.1 or later, type `$env:E2B_API_KEY = Read-Host -MaskInput -Prompt 'E2B_API_KEY'`, then `if ($env:E2B_API_KEY) { 'E2B_API_KEY is set' } else { 'E2B_API_KEY is not set' }`. In other shells, set and export the variable using your shell's hidden-input prompt. Keep the key off the command line. Then re-run `omega init --sandbox remote --sandbox-provider e2b --force`.
- **docker**: Docker is not installed. Fix: install Docker, then re-run `omega init --force`.
- **local, full network**: no isolation on this host. This mode is not used or recommended for NightWatch.
- **local** (what `omega init` wrote): no network confinement mechanism on Windows. Fix: none on this host; pick another sandbox above.

<details><summary>The full line omega init wrote</summary>

Sandbox: local, network none cannot be enforced on this host (no network confinement mechanism on Windows), so its shell commands will be refused. Fix: install Docker and re-run omega init (without --sandbox local), which then writes a docker sandbox, or opt in to full network by setting "network": "full" in omega.agent.json

</details>

## Project status

NightWatch's first vertical slice is implemented on the feature branch. A real Quizify-AI repair, Linux crash-recovery pass, PR Quality Gate, and PR publication are not claimed by the offline test suite. See [NIGHTWATCH.md](NIGHTWATCH.md) for the evidence required before a task can be marked verified.

This repository is licensed under the [Apache License 2.0](LICENSE).
