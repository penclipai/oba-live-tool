# RecorderLifecycle

TLC reached 548 states, more than the chart budget of 500, so the command wrote no chart.mmd.

## Rules that hold
NoDuplicateWriter, ConcurrencyBounded, NoWriteAfterCancel, OnlyManagedTempDeleted, NoDataLossOnPostProcess, NoDeleteWhileBusy, AtomicPublishOnly, DiskGuardRespected, CleanShutdownConvergence, NoStuckActiveOnSaveFail, NoDeadlock
