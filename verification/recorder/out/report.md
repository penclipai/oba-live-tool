# RecorderLifecycle

TLC reached 182 states and 422 steps. The chart draws 57 states and 264 arrows.
The chart does not draw 22 steps that stay in one chart state.

## Rules that hold
NoDuplicateWriter, NoDataLossOnPostProcess, NoDeleteWhileBusy, AtomicPublishOnly, DiskGuardRespected, CleanShutdownConvergence, NoDeadlock
