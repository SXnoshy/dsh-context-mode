// D-CI-EXITCODE-1: a node:test reporter for the CI v2 unit step, next to the spec reporter.
// When a test file process ends on its own (process.exit, a crash, a signal), node emits a file-level test:fail whose
// details.error carries exitCode and signal. The spec reporter prints only "test failed"; this reporter prints one line
// with both values, so a CI log names the file and how its process ended.
export default async function* exitCodeReporter(source) {
  for await (const event of source) {
    if (event.type !== "test:fail") continue;
    const error = event.data.details?.error;
    if (error?.exitCode === undefined) continue;
    yield `file process ended: ${event.data.file ?? event.data.name} exitCode=${error.exitCode} signal=${error.signal}\n`;
  }
}
