// The tests use the same temporary projects and scripted agents as the demonstration.
export * from '../examples/demo/harness.mjs';

// Tests that run inside a Claude Code session would otherwise all count as that one Claude process.
delete process.env.CLAUDE_PID;
