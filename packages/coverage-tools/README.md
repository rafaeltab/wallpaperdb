# Coverage tools

Private Node.js commands for assembling Istanbul coverage reports and scoring workspace source with the CRAP analyzer.

Workspaces declare this package as a development dependency. Turbo builds the commands, schedules the tests, and caches the resulting reports. The analyzer's own tasks use the root package's tools dependency so the analyzer remains a dependency of the tools. See the [coverage guide](../../docs/coverage.md).
