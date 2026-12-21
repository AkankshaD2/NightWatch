import {
  claimWaitingWorkflowRun,
  continueWorkflowRunRecord,
  createOmega,
  EchoModelProvider,
  FileWorkflowRunStore,
  saveClaimedWorkflowRun,
  tool,
  type JsonObject
} from "@future-agi/omega-core";

async function main() {
  const [storePath, runId] = process.argv.slice(2);

  if (!storePath || !runId) {
    throw new Error("Expected workflow store path and run ID.");
  }

  const store = new FileWorkflowRunStore(storePath);
  const saved = await store.get(runId);

  if (!saved) {
    throw new Error(`Workflow run not found: ${runId}`);
  }

  const waiting = saved.run.output as {
    waiting?: { checkpointId?: string };
  };

  const checkpointId = waiting.waiting?.checkpointId;

  if (!checkpointId) {
    throw new Error("Saved run has no waiting checkpoint.");
  }

  const checkpoint = saved.run.checkpoints.find(
    (item) => item.id === checkpointId
  );

  if (!checkpoint) {
    throw new Error("Waiting checkpoint was not found.");
  }

  const effectTool = tool<JsonObject, JsonObject>({
    name: "checkpoint_test_effect",
    description: "Must not execute during checkpoint recovery.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      throw new Error("RECOVERY FAILURE: completed effect executed again.");
    }
  });

  const app = createOmega({
    providers: [new EchoModelProvider()],
    tools: [effectTool]
  });

  const claim = await claimWaitingWorkflowRun(store, saved.id, {
    expectedCheckpointId: checkpoint.id,
    source: "separate-node-process-recovery-test"
  });

  const resumed = await app.resumeWorkflow(
    saved.workflow,
    saved.input.input,
    {
      checkpoint,
      previousSteps: saved.run.steps,
      previousCheckpoints: saved.run.checkpoints,
      runId: saved.id
    }
  );

  const continuation = continueWorkflowRunRecord({
    record: claim.record,
    workflow: saved.workflow,
    input: saved.input,
    run: resumed,
    checkpointId: checkpoint.id,
    source: "separate-node-process-recovery-test"
  });

  await saveClaimedWorkflowRun(store, continuation, claim.claimId);

  if (resumed.status !== "succeeded") {
    throw new Error(`Expected succeeded, received ${resumed.status}.`);
  }

  process.stdout.write(JSON.stringify({
    status: resumed.status,
    runId: saved.id,
    checkpointId
  }));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
