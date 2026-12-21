const mode = process.argv[2];

if (mode === "slow") {
  setTimeout(() => {
    process.stdout.write("late result\n");
  }, 5_000);
} else if (mode === "invalid") {
  process.stdout.write("not-json\n");
} else {
  const succeeded = mode === "success";
  const result = {
    schema_version: 1,
    outcome: { status: succeeded ? "completed" : "failed" },
    exit_code: succeeded ? 0 : 2,
    exit_classification: succeeded ? "success" : "failure"
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!succeeded) process.exitCode = 2;
}
